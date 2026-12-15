import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { createHealthSummaryLinkToken } from '@/lib/health-summary-link';
import { requestOrigin } from '@/lib/signed-link';
import { requireActiveEmcr } from '@/lib/emcr/activation';
import { activeSessionPatient } from '../../_lib/owned-record';

/**
 * POST /api/patients/me/health-summary/pdf-link
 * A 10-minute link to the health summary as a PDF, for the app to open in the browser or share.
 * The PDF covers the same clinics this session sees.
 */
export async function POST(request: NextRequest) {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);
  const locked = await requireActiveEmcr(session, 'health_summary');
  if (locked) return locked;

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const { token, expiresAt } = createHealthSummaryLinkToken(session.patientId, session.tid);
    return NextResponse.json({
      success: true,
      data: { url: `${requestOrigin(request)}/api/health-summary/${token}`, expiresAt: expiresAt.toISOString() },
    });
  } catch (error) {
    logger.error('Error creating health summary PDF link', error as Error);
    return NextResponse.json({ success: false, error: 'Could not prepare the PDF. Try again.' }, { status: 500 });
  }
}
