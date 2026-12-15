import { after } from 'next/server';
import { getSettings } from '@/lib/settings';
import { ConsultTakenError, callInWaiting, firstCheckedInWaiting } from '@/lib/data/queue';
import { findConsultBlocker } from '@/lib/queue-consult';
import { shortQueueNumber, type NextCalled } from '@/lib/queue-order';

/**
 * Calls in the next patient once a consult has ended, when the clinic has turned this on. `doctor`
 * is the line that just came free (none for the unassigned line). A doctor with an empty line takes
 * the next unassigned patient; the unassigned line never takes a doctor's patient. Patients who
 * haven't checked in are passed over. Never throws: the consult has already ended by now.
 */
export async function callNextPatient(tenantId: string, doctor?: string | null): Promise<NextCalled | null> {
  try {
    const tid = String(tenantId);
    const doctorId = doctor ? String(doctor) : null;
    // Not automationEnabled(): that counts a clinic with no stored value as on.
    const settings = await getSettings(tid);
    if (settings?.automationSettings?.autoCallNextPatient !== true) return null;

    const next = (await firstCheckedInWaiting(tid, doctorId)) ?? (doctorId ? await firstCheckedInWaiting(tid, null) : null);
    if (!next) return null;

    if (await findConsultBlocker(tid, { _id: next, doctor: doctorId })) return null;

    // Only while still waiting, so a desk clicking Call in at the same moment wins cleanly.
    const called = await callInWaiting(tid, next, doctorId);
    if (!called) return null;

    after(() =>
      import('@/lib/automations/queue-notifications')
        .then(({ notifyQueuePatient }) => notifyQueuePatient({ queueId: called.id, tenantId: tid, newStatus: 'in-progress' }))
        .catch((error) => console.error('[queue-auto-call] Error sending the call-in notification:', error))
    );

    return { name: called.patientName ?? '', number: shortQueueNumber(called.queueNumber ?? '') };
  } catch (error) {
    // Lost the race on the one-consult-per-doctor index: someone was called in first, which is fine.
    if (!(error instanceof ConsultTakenError)) console.error('[queue-auto-call] Error calling the next patient:', error);
    return null;
  }
}
