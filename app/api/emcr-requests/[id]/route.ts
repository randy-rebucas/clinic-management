import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isHexId } from '@/lib/db/ids';
import { addEmcrDependents, findEmcrAccount } from '@/lib/data/emcr-accounts';
import {
  approveAdultProfileRequests,
  decideEmcrRequest,
  getEmcrRequest,
  patientContacts,
  type EmcrAccessRequest,
} from '@/lib/data/emcr-invites';
import { clinicDisplayNames } from '@/lib/data/tenants';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { createAuditLog } from '@/lib/audit';
import { parseBody, isValidationError } from '@/lib/api/validate';
import logger from '@/lib/logger';
import { addClinicGuardian } from '@/lib/patient-family';
import { forgetAccountCache } from '@/lib/emcr/account';
import { sendSignInInstructions } from '@/lib/emcr/notify';

const DecideSchema = z
  .object({
    action: z.enum(['approve', 'reject']),
    /** Access requests: the clinic record that is this person (staff pick it). */
    patientId: z.string().refine((v) => isHexId(v)).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

/**
 * PATCH /api/emcr-requests/[id]  (patients → write)
 * Body: { action: 'approve' | 'reject', patientId?, note? }
 *
 * - access, approve: send eMCR sign-in instructions to the phone/email **on the patient's
 *   record** (`patientId`, or the record matched when the request came in). Fix the record's
 *   contact details first; 409 NO_CONTACT when it has neither.
 * - adult_profile, approve: after confirming consent in person, the account holder may manage
 *   this patient's records (a clinic family link, which does not lapse).
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const denied = await requirePermission(ctx.session, 'patients', 'write');
  if (denied) return denied;

  const { id } = await params;
  if (!isValidId(id)) return notFound('Request');
  const parsed = await parseBody(request, DecideSchema);
  if (isValidationError(parsed)) return parsed;
  const body = parsed.data;

  try {
    const req = await getEmcrRequest(ctx.tenantId, id);
    if (!req) return notFound('Request');
    if (req.status !== 'pending') return NextResponse.json({ success: false, error: 'This request was already handled.' }, { status: 409 });

    const decided = { decidedById: ctx.session.userId ?? null, decidedAt: new Date(), ...(body.note ? { note: body.note } : {}) };

    if (body.action === 'reject') {
      await decideEmcrRequest(req.id, 'rejected', decided);
      await audit(ctx, request, req, 'rejected');
      return NextResponse.json({ success: true });
    }

    const patientId = body.patientId?.toLowerCase() ?? req.patientId ?? null;
    if (!patientId) return NextResponse.json({ success: false, error: 'Choose the patient record this request is for.' }, { status: 400 });
    const [patient] = await patientContacts([patientId], { tenantId: ctx.tenantId, activeOnly: true });
    if (!patient) return notFound('Patient');

    if (req.kind === 'access') {
      const clinicName = (await clinicDisplayNames([ctx.tenantId])).get(ctx.tenantId);
      const sent = await sendSignInInstructions({
        firstName: patient.firstName,
        phone: patient.phone,
        email: patient.email,
        clinicName,
      });
      if (!sent.sms && !sent.email) {
        return NextResponse.json(
          { success: false, code: 'NO_CONTACT', error: 'Add a mobile number or email to the patient’s record first, then approve again.' },
          { status: 409 }
        );
      }
      await decideEmcrRequest(req.id, 'approved', decided, patient._id);
      await audit(ctx, request, req, 'approved', patient._id);
      return NextResponse.json({ success: true, data: { sentBy: sent.sms ? 'sms' : 'email' } });
    }

    // adult_profile
    const account = req.accountId ? await findEmcrAccount({ id: req.accountId }) : null;
    if (!account || account.disabled) return NextResponse.json({ success: false, error: 'The eMCR account no longer exists.' }, { status: 409 });
    if (account.selfPatientId) {
      await addClinicGuardian({
        dependentId: patient._id,
        guardianId: account.selfPatientId,
        tenantId: ctx.tenantId,
        relationship: req.relationship ?? undefined,
        addedBy: ctx.session.userId,
      });
    } else {
      await addEmcrDependents(
        account._id,
        [{ patientId: patient._id, ...(req.relationship ? { relationship: req.relationship } : {}), source: 'clinic', tenantId: ctx.tenantId }],
        { replace: true }
      );
      forgetAccountCache();
    }
    // Settles duplicates of this request at this clinic only: the link opens just this clinic's
    // records, so each other clinic still checks consent at its own desk.
    await approveAdultProfileRequests(
      { requestId: req.id, accountId: account._id, tenantId: ctx.tenantId, patientId: patient._id, firstName: req.firstName, dateOfBirth: req.dateOfBirth },
      decided
    );
    await audit(ctx, request, req, 'approved', patient._id);
    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error('Error deciding eMCR request', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to update the request' }, { status: 500 });
  }
}

async function audit(ctx: { session: any; tenantId: string }, request: NextRequest, req: EmcrAccessRequest, outcome: string, patientId?: string) {
  await createAuditLog({
    userId: ctx.session.userId,
    userEmail: ctx.session.email,
    userRole: ctx.session.role,
    tenantId: ctx.tenantId,
    action: 'update',
    resource: 'patient',
    resourceId: patientId ?? req.patientId ?? undefined,
    dataSubject: patientId ?? req.patientId ?? undefined,
    requestMethod: 'PATCH',
    requestPath: request.nextUrl.pathname,
    description:
      req.kind === 'access'
        ? `eMCR access request ${outcome}${outcome === 'approved' ? ': sign-in instructions sent to the contact on file' : ''}`
        : `eMCR request to manage this patient’s records ${outcome}${req.relationship ? ` (${req.relationship})` : ''}`,
    metadata: { emcrRequestId: req.id, kind: req.kind },
  });
}
