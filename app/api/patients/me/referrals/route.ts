import { NextRequest, NextResponse } from 'next/server';
import { patientReferralPage } from '@/lib/data/patient-app-records';
import { selectPaths } from '@/lib/data/patient-app';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { parsePagination, resolveTenantScope } from '../_lib/patient-scope';
import { activeSessionPatient } from '../_lib/owned-record';
import { linkedRecords } from '../_lib/linked-records';
import { clinicNames } from '../_lib/clinic-names';
import { dropFields, LOCKED_REFERRAL_DROP } from '../_lib/locked-list';
import { requireActiveEmcr } from '@/lib/emcr/activation';
import { PATIENT_REFERRAL_SELECT, toPatientReferral } from './_lib/referral-view';

/**
 * GET /api/patients/me/referrals
 * The authenticated patient's referrals (to a specialist or another clinic), newest first:
 * who to, why, status, dates and the appointment booked from it. Staff notes are never sent.
 * Query params: page (default 1), limit (default 20, max 50), tenantId?
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const searchParams = request.nextUrl.searchParams;
    const { page, limit, skip } = parsePagination(searchParams, { defaultLimit: 20, maxLimit: 50 });

    const linked = await linkedRecords(patient);
    const tenant = resolveTenantScope(linked.tenantIds, session, searchParams.get('tenantId'));
    if (!tenant.ok) return tenant.response;

    // Never patient-to-patient referrals; doctors and this person's appointment populated.
    const { docs, total } = await patientReferralPage({ patientIds: linked.patientIds, tenantIds: tenant.scope }, { skip, limit });
    const rows = docs.map((d) => selectPaths(d, PATIENT_REFERRAL_SELECT));
    const names = await clinicNames(rows.map((r) => r.tenantId));

    // Without an active eMCR year: who to and when, not why (locked-list.ts).
    const locked = (await requireActiveEmcr(session, 'records')) !== null;
    const data = rows.map((r) => toPatientReferral(r, names));

    return NextResponse.json({
      success: true,
      data: locked ? data.map((r) => dropFields(r as Record<string, any>, LOCKED_REFERRAL_DROP)) : data,
      ...(locked ? { activationRequired: true } : {}),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    logger.error('Error fetching patient referrals', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch referrals' }, { status: 500 });
  }
}
