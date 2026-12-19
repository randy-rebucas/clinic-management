import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientReferral } from '@/lib/data/patient-app-records';
import { selectPaths } from '@/lib/data/patient-app';
import { ownedRecordContext, isOwnedRecordError, recordNotFound } from '../../_lib/owned-record';
import { clinicNames } from '../../_lib/clinic-names';
import { PATIENT_REFERRAL_SELECT, toPatientReferral } from '../_lib/referral-view';

/**
 * GET /api/patients/me/referrals/[id]
 * One of the authenticated patient's referrals (same fields as the list). The letter PDF:
 * POST /api/patients/me/referrals/[id]/pdf-link.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await ownedRecordContext(request, id, 'Referral', 'records');
    if (isOwnedRecordError(ctx)) return ctx;

    const found = await patientReferral(ctx.scope, ctx.id);
    if (!found) return recordNotFound('Referral');
    const referral = selectPaths(found, PATIENT_REFERRAL_SELECT);

    return NextResponse.json({ success: true, data: toPatientReferral(referral, await clinicNames([referral.tenantId])) });
  } catch (error) {
    logger.error('Error fetching patient referral detail', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch referral' }, { status: 500 });
  }
}
