import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientVisit } from '@/lib/data/patient-app-records';
import { ownedRecordContext, isOwnedRecordError, recordNotFound } from '../../_lib/owned-record';

/**
 * GET /api/patients/me/visits/[id]
 * Returns a single visit detail for the authenticated patient (provider as `{ _id, name }`;
 * the fields in _lib/visit-fields.ts left out; drafts are not found)
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    // Own visit, at the patient's clinics (session clinic scope applies); malformed id → 404.
    const ctx = await ownedRecordContext(request, id, 'Visit', 'records');
    if (isOwnedRecordError(ctx)) return ctx;

    const visit = await patientVisit(ctx.scope, ctx.id);
    if (!visit) return recordNotFound('Visit');

    return NextResponse.json({ success: true, data: visit });
  } catch (error: any) {
    logger.error('Error fetching patient visit detail', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch visit' },
      { status: 500 }
    );
  }
}
