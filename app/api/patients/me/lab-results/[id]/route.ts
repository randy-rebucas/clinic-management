import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientLab } from '@/lib/data/patient-app-records';
import { ownedRecordContext, isOwnedRecordError, recordNotFound } from '../../_lib/owned-record';
import { toPatientLabResult, withoutHiddenLabFields } from '../../_lib/lab-result-fields';

/**
 * GET /api/patients/me/lab-results/[id]
 * One of the authenticated patient's lab results (not while it awaits a clinician's review).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const ctx = await ownedRecordContext(request, id, 'Lab result', 'records');
    if (isOwnedRecordError(ctx)) return ctx;

    const labResult = await patientLab(ctx.scope, ctx.id);
    if (!labResult) return recordNotFound('Lab result');

    return NextResponse.json({ success: true, data: toPatientLabResult(withoutHiddenLabFields(labResult)) });
  } catch (error) {
    logger.error('Error fetching patient lab result detail', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch lab result' }, { status: 500 });
  }
}
