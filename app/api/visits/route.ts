import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createVisitSchema, signatureWithMetadata } from '@/lib/visit-schema';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeInTz, combineDateAndTimeInTz } from '@/lib/tz';
import { patientAtClinic } from '@/lib/data/appointments';
import { findTenantAccount } from '@/lib/data/users';
import {
  VISIT_STATUSES,
  VisitInputError,
  createVisit,
  listVisits,
  populateVisits,
  visitDocs,
  type VisitListQuery,
  type VisitStatus,
} from '@/lib/data/visits';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'visits', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const patientId = searchParams.get('patientId');
    const providerId = searchParams.get('providerId');
    const status = searchParams.get('status');
    const date = searchParams.get('date');
    const search = (searchParams.get('search') || '').trim().slice(0, 100);
    const visitType = searchParams.get('visitType');
    const diagnosis = (searchParams.get('diagnosis') || '').trim().slice(0, 20);
    const mine = searchParams.get('mine') === 'true';
    const pageParam = searchParams.get('page');
    const page = Math.max(parseInt(pageParam || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '', 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);

    const query: VisitListQuery = {};
    if (mine) query.providerId = session.userId;
    if (visitType) query.visitType = visitType;
    if (diagnosis) query.diagnosis = diagnosis;
    // Visit code, or the name / code / phone of a patient of this clinic.
    if (search) query.search = search;
    if (patientId) {
      if (!isValidId(patientId)) return NextResponse.json({ success: true, data: [] });
      query.patientId = patientId;
    }
    if (providerId) {
      if (!isValidId(providerId)) return NextResponse.json({ success: true, data: [] });
      query.providerId = providerId;
    }
    if (status && VISIT_STATUSES.includes(status as VisitStatus)) {
      query.status = status as VisitStatus;
    }
    if (date) {
      const tz = await getTenantTimezone(tenantId);
      const { start, end } = /^\d{4}-\d{2}-\d{2}$/.test(date)
        ? dayRangeInTz(combineDateAndTimeInTz(date, '12:00', tz), tz)
        : dayRangeInTz(date, tz);
      query.dateFrom = start;
      query.dateTo = end;
    }

    // Paged when `page` is passed (the visits list, ordered by status then newest); otherwise the newest `limit` (other screens).
    if (pageParam) {
      const { rows, total = 0 } = await listVisits(tenantId, query, { limit, offset: (page - 1) * limit });
      return NextResponse.json({ success: true, data: rows, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
    }

    const { rows } = await listVisits(tenantId, query, { limit });
    return NextResponse.json({ success: true, data: rows });
  } catch (error: any) {
    console.error('Error fetching visits:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch visits' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'visits', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const parsed = await parseBody(request, createVisitSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    const { checkSubscriptionLimit } = await import('@/lib/subscription-limits');
    const limitCheck = await checkSubscriptionLimit(tenantId, 'createVisit');
    if (!limitCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: limitCheck.reason || 'Subscription limit exceeded',
          limit: limitCheck.limit,
          current: limitCheck.current,
          remaining: limitCheck.remaining,
        },
        { status: 403 }
      );
    }

    if (!(await patientAtClinic(tenantId, body.patient))) {
      return NextResponse.json(
        { success: false, error: 'Invalid patient selected. Please select a patient from this clinic.' },
        { status: 400 }
      );
    }

    if (body.provider && body.provider !== session.userId) {
      const provider = await findTenantAccount(tenantId, { id: body.provider.toLowerCase() });
      if (!provider) {
        return NextResponse.json({ success: false, error: 'Invalid provider' }, { status: 400 });
      }
    }

    const row = await createVisit(tenantId, {
      ...body,
      digitalSignature: signatureWithMetadata(body.digitalSignature, session.userId, request),
      provider: body.provider || session.userId,
      contentAuthor: session.userId,
    });
    const [visit] = await populateVisits(tenantId, await visitDocs([row], { attachments: true, links: true }));

    // Auto-create prescription if medications are present in treatment plan. A draft is not a
    // finished note: its prescription (and the patient's email) waits until it is saved as open.
    let prescriptionId: string | undefined;
    if (visit.status !== 'draft' && body.treatmentPlan?.medications && body.treatmentPlan.medications.length > 0) {
      try {
        const { createPrescriptionFromVisit } = await import('@/lib/automations/prescription-from-visit');
        const prescription = await createPrescriptionFromVisit({
          visitId: visit._id,
          tenantId: ctx.tenantId,
          createdBy: session.userId,
          shouldSendNotification: true,
        });
        if (prescription && (prescription as any)._id) {
          prescriptionId = (prescription as any)._id.toString();
        }
      } catch (error) {
        console.error('Error auto-creating prescription from visit:', error);
      }
    }

    return NextResponse.json({ success: true, data: visit, prescriptionId }, { status: 201 });
  } catch (error: any) {
    if (error instanceof VisitInputError) {
      return NextResponse.json({ success: false, error: 'Invalid visit data' }, { status: 400 });
    }
    console.error('Error creating visit:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create visit' },
      { status: 500 }
    );
  }
}
