import { NextRequest, NextResponse } from 'next/server';
import { isAdmin, requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createPrescriptionSchema } from '@/lib/prescription-schema';
import { patientAtClinic } from '@/lib/data/appointments';
import { getVisitRow } from '@/lib/data/visits';
import { findTenantAccount } from '@/lib/data/users';
import { createPrescription, getPrescription, listPrescriptions } from '@/lib/data/prescriptions';

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'prescriptions', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const patientId = searchParams.get('patientId');
    const visitId = searchParams.get('visitId');
    const status = searchParams.get('status');
    const search = (searchParams.get('search') || '').trim().slice(0, 100);
    const medication = (searchParams.get('medication') || '').trim().slice(0, 200);
    const mine = searchParams.get('mine') === 'true';
    const pageParam = searchParams.get('page');
    const page = Math.max(parseInt(pageParam || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '', 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);

    if (patientId && !isValidId(patientId)) return NextResponse.json({ success: true, data: [] });
    if (visitId && !isValidId(visitId)) return NextResponse.json({ success: true, data: [] });

    const query = {
      prescribedById: mine ? session.userId : undefined,
      medication: medication || undefined,
      search: search || undefined,
      patientId: patientId || undefined,
      visitId: visitId || undefined,
      // "waiting" = not yet fully dispensed; otherwise one known status.
      status: status || undefined,
    };

    // Paged when `page` is passed (the prescriptions list); otherwise the newest `limit` (other screens).
    if (pageParam) {
      const { rows, total = 0 } = await listPrescriptions(tenantId, query, { limit, offset: (page - 1) * limit });
      return NextResponse.json({ success: true, data: rows, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
    }

    const { rows } = await listPrescriptions(tenantId, query, { limit });
    return NextResponse.json({ success: true, data: rows });
  } catch (error: any) {
    console.error('Error fetching prescriptions:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch prescriptions' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'prescriptions', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const parsed = await parseBody(request, createPrescriptionSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    if (!(await patientAtClinic(tenantId, body.patient))) {
      return NextResponse.json(
        { success: false, error: 'Invalid patient selected. Please select a patient from this clinic.' },
        { status: 400 }
      );
    }
    if (body.visit) {
      const visit = await getVisitRow(tenantId, body.visit);
      if (!visit || visit.patientId !== body.patient.toLowerCase()) {
        return NextResponse.json({ success: false, error: 'Invalid visit' }, { status: 400 });
      }
    }
    if (body.prescribedBy && body.prescribedBy !== session.userId) {
      // Prescribing under another doctor's name (and signature) is for an admin only.
      if (!isAdmin(session)) {
        return NextResponse.json({ success: false, error: 'You can only prescribe under your own name.' }, { status: 403 });
      }
      if (!(await findTenantAccount(tenantId, { id: body.prescribedBy.toLowerCase() }))) {
        return NextResponse.json({ success: false, error: 'Invalid prescriber' }, { status: 400 });
      }
    }

    // The signature carries the signed-in user's own name, never a name the browser supplied.
    const signer = body.digitalSignature ? await findTenantAccount(tenantId, { id: session.userId.toLowerCase() }) : null;

    const row = await createPrescription(tenantId, {
      patientId: body.patient,
      visitId: body.visit ?? null,
      prescribedById: body.prescribedBy || session.userId,
      contentAuthorId: session.userId,
      notes: body.notes,
      status: body.status,
      medications: body.medications,
      digitalSignature: body.digitalSignature
        ? {
            ...body.digitalSignature,
            providerName: signer?.name || body.digitalSignature.providerName,
            signedAt: new Date().toISOString(),
          }
        : null,
      drugInteractions: body.drugInteractions,
    });

    const prescription = await getPrescription(tenantId, row.id, { visitFields: false });
    return NextResponse.json({ success: true, data: prescription }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating prescription:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create prescription' },
      { status: 500 }
    );
  }
}
