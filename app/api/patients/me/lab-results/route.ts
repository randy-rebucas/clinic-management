import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { parsePagination, resolveTenantScope } from '../_lib/patient-scope';
import { activeSessionPatient } from '../_lib/owned-record';
import { linkedRecords } from '../_lib/linked-records';
import { patientLabPage } from '@/lib/data/patient-app-records';
import { toPatientLabResult, withoutHiddenLabFields } from '../_lib/lab-result-fields';
import { LOCKED_LAB_RESULT_FIELDS, pickFields } from '../_lib/locked-list';
import { requireActiveEmcr } from '@/lib/emcr/activation';

/**
 * GET /api/patients/me/lab-results
 * Returns a paginated list of the authenticated patient's lab results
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

    // This person's records at every clinic (one per clinic when linked by phone).
    const linked = await linkedRecords(patient);
    const tenant = resolveTenantScope(linked.tenantIds, session, searchParams.get('tenantId'));
    if (!tenant.ok) return tenant.response;

    // Not those awaiting a clinician's review; staff-only fields left out (_lib/lab-result-fields.ts).
    const { docs, total } = await patientLabPage({ patientIds: linked.patientIds, tenantIds: tenant.scope }, { skip, limit });
    const labResults = docs.map(withoutHiddenLabFields);

    // Without an active eMCR year: which tests exist, not their values (_lib/locked-list.ts).
    const locked = (await requireActiveEmcr(session, 'records')) !== null;
    const data = labResults.map((r) =>
      locked ? pickFields(r as Record<string, unknown>, LOCKED_LAB_RESULT_FIELDS) : toPatientLabResult(r as Record<string, unknown>)
    );

    return NextResponse.json({
      success: true,
      data,
      ...(locked ? { activationRequired: true } : {}),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    logger.error('Error fetching patient lab results', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch lab results' },
      { status: 500 }
    );
  }
}
