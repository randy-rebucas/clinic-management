import { NextRequest, NextResponse } from 'next/server';
import { patientPrescription } from '@/lib/data/patient-app-records';
import { selectPaths } from '@/lib/data/patient-app';
import { PATIENT_PRESCRIPTION_SELECT } from '../../_lib/prescription-fields';
import logger from '@/lib/logger';
import { ownedRecordContext, isOwnedRecordError, recordNotFound } from '../../_lib/owned-record';

/**
 * GET /api/patients/me/prescriptions/[id]
 * One of the authenticated patient's prescriptions (prescriber and visit header as in the list).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const ctx = await ownedRecordContext(request, id, 'Prescription');
    if (isOwnedRecordError(ctx)) return ctx;

    const prescription = await patientPrescription(ctx.scope, ctx.id);
    if (!prescription) return recordNotFound('Prescription');

    return NextResponse.json({ success: true, data: selectPaths(prescription, PATIENT_PRESCRIPTION_SELECT) });
  } catch (error) {
    logger.error('Error fetching patient prescription detail', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch prescription' }, { status: 500 });
  }
}
