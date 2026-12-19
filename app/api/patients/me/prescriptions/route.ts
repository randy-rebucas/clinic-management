import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { patientPrescriptionPage } from '@/lib/data/patient-app-records';
import { selectPaths } from '@/lib/data/patient-app';
import { PATIENT_PRESCRIPTION_SELECT } from '../_lib/prescription-fields';
import { parsePagination, resolveTenantScope } from '../_lib/patient-scope';
import { activeSessionPatient } from '../_lib/owned-record';
import { linkedRecords } from '../_lib/linked-records';

/**
 * GET /api/patients/me/prescriptions
 * Returns a paginated list of the authenticated patient's prescriptions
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

    // prescribedBy as { _id, name }; visit as its header when it is this person's (_lib/prescription-visit.ts).
    const { docs, total } = await patientPrescriptionPage({ patientIds: linked.patientIds, tenantIds: tenant.scope }, { skip, limit });
    const prescriptions = docs.map((d) => selectPaths(d, PATIENT_PRESCRIPTION_SELECT));

    return NextResponse.json({
      success: true,
      data: prescriptions,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    logger.error('Error fetching patient prescriptions', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch prescriptions' },
      { status: 500 }
    );
  }
}
