import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { patientVisitPage } from '@/lib/data/patient-app-records';
import { parsePagination, resolveTenantScope } from '../_lib/patient-scope';
import { linkedRecords } from '../_lib/linked-records';
import { activeSessionPatient } from '../_lib/owned-record';
import { LOCKED_VISIT_FIELDS, pickFields } from '../_lib/locked-list';
import { requireActiveEmcr } from '@/lib/emcr/activation';

/**
 * GET /api/patients/me/visits
 * Returns a paginated list of the authenticated patient's visits (drafts hidden)
 * Query params: page (default 1), limit (default 10, max 50), tenantId?
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);

  if (!session) return patientAuthError(request);

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const searchParams = request.nextUrl.searchParams;
    const { page, limit, skip } = parsePagination(searchParams, { defaultLimit: 10, maxLimit: 50 });

    // This person's records at every clinic (one per clinic when linked by phone), optionally
    // narrowed to one clinic within the session's scope.
    const linked = await linkedRecords(patient);
    const tenant = resolveTenantScope(linked.tenantIds, session, searchParams.get('tenantId'));
    if (!tenant.ok) return tenant.response;

    const { docs: visits, total } = await patientVisitPage({ patientIds: linked.patientIds, tenantIds: tenant.scope }, { skip, limit });

    // Without an active eMCR year: when and with whom, not the clinical content (locked-list.ts).
    const locked = (await requireActiveEmcr(session, 'records')) !== null;

    return NextResponse.json({
      success: true,
      data: locked ? visits.map((v) => pickFields(v as Record<string, any>, LOCKED_VISIT_FIELDS)) : visits,
      ...(locked ? { activationRequired: true } : {}),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    logger.error('Error fetching patient visits', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch visits' },
      { status: 500 }
    );
  }
}
