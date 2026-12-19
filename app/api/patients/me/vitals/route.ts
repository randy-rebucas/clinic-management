import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { patientVitalsVisits } from '@/lib/data/patient-app-records';
import { parsePagination, resolveTenantScope } from '../_lib/patient-scope';
import { linkedRecords } from '../_lib/linked-records';
import { activeSessionPatient } from '../_lib/owned-record';
import { requireActiveEmcr } from '@/lib/emcr/activation';

/**
 * GET /api/patients/me/vitals
 * Returns vitals history for the authenticated patient, in chronological order.
 * Query params: limit (default 20, max 100), tenantId?
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);
  const locked = await requireActiveEmcr(session, 'records');
  if (locked) return locked;

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const searchParams = request.nextUrl.searchParams;
    const { limit } = parsePagination(searchParams, { defaultLimit: 20, maxLimit: 100 });
    // This person's records at every clinic (one per clinic when linked by phone).
    const linked = await linkedRecords(patient);
    const tenant = resolveTenantScope(linked.tenantIds, session, searchParams.get('tenantId'));
    if (!tenant.ok) return tenant.response;

    // Not drafts; newest first, then shown oldest first.
    const visits = await patientVitalsVisits({ patientIds: linked.patientIds, tenantIds: tenant.scope }, limit);

    const vitalsHistory = visits
      .filter((v) => v.vitals && Object.values(v.vitals as object).some((val) => val != null))
      .map((v) => ({
        visitId: v._id,
        visitCode: v.visitCode ?? undefined,
        visitType: v.visitType,
        date: v.date,
        vitals: v.vitals,
      }))
      .reverse();

    return NextResponse.json({ success: true, data: vitalsHistory });
  } catch (error: any) {
    logger.error('Error fetching patient vitals history', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch vitals history' },
      { status: 500 }
    );
  }
}
