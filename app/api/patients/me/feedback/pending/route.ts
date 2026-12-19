import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { FEEDBACK_WINDOW_MS, feedbackProviderName } from '@/lib/visit-feedback';
import { pendingFeedbackVisits } from '@/lib/data/patient-app-records';
import { scopedTenantIds } from '../../_lib/patient-scope';
import { linkedRecords } from '../../_lib/linked-records';
import { activeSessionPatient } from '../../_lib/owned-record';
import { clinicNames } from '../../_lib/clinic-names';

/** At most this many visits are offered at once (the app shows the newest). */
const MAX_PENDING = 5;

/**
 * GET /api/patients/me/feedback/pending
 * The patient's recent visits (last 30 days) their clinic asked for feedback on and that have
 * none yet, newest first, for the app's "How was your visit?" prompt. Only what the prompt
 * needs: never the SMS/email link token.
 * → 200 [{ visitId, visitDate, visitType, providerName, clinicName, tenantId }]
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    // Not drafts, asked for feedback in the window, no answer yet (surveys), newest first.
    const linked = await linkedRecords(patient);
    const pending = await pendingFeedbackVisits(
      { patientIds: linked.patientIds, tenantIds: scopedTenantIds(linked.tenantIds, session) },
      new Date(Date.now() - FEEDBACK_WINDOW_MS),
      MAX_PENDING
    );
    if (!pending.length) return NextResponse.json({ success: true, data: [] });

    const clinicName = await clinicNames(pending.map((v) => v.tenantId));

    const data = pending.map((v) => ({
      visitId: v._id,
      visitDate: v.date,
      visitType: v.visitType ?? null,
      providerName: feedbackProviderName(v.provider),
      clinicName: (v.tenantId && clinicName.get(v.tenantId)) ?? null,
      tenantId: v.tenantId ?? null,
    }));

    return NextResponse.json({ success: true, data });
  } catch (error) {
    logger.error('Error fetching pending visit feedback', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch pending feedback' }, { status: 500 });
  }
}
