import { NextRequest, NextResponse } from 'next/server';
import { createAuditLog } from '@/lib/audit';
import logger from '@/lib/logger';
import { applyRateLimit, rateLimiters } from '@/lib/middleware/rate-limit';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { readCheckInQr, verifyCheckInCode } from '@/lib/clinic-checkin';
import { getSettings } from '@/lib/settings';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeInTz } from '@/lib/tz';
import { scopedTenantIds } from '../_lib/patient-scope';
import { linkedRecords, recordAtClinic } from '../_lib/linked-records';
import { activeSessionPatient } from '../_lib/owned-record';
import { countWaitingAhead, seatPatientOnce } from '@/lib/data/queue';
import { getSignInPatient } from '@/lib/data/patient-auth';
import {
  arrivableAppointmentToday,
  getQueueRowById,
  livePatientQueueRow,
  markQueueCheckedIn,
  patientQueueDoc,
} from '@/lib/data/patient-app-schedule';
import { requireActiveEmcr } from '@/lib/emcr/activation';
import { readJson } from '@/lib/api/validate';

function refuse(status: number, code: string, error: string) {
  return NextResponse.json({ success: false, code, error }, { status });
}

/**
 * POST /api/patients/me/check-in
 * Body: { qrCode } — the clinic's check-in QR (lib/clinic-checkin.ts), scanned on arrival.
 *
 * Marks the patient's queue entry at that clinic as checked in, or, when they have an
 * appointment there today but no queue entry yet, seats them in the queue already checked in.
 * → 200 { status: 'checked-in' | 'already-checked-in', queue: { …entry, position, clinic } }
 *
 * Errors (`code`): 400 INVALID_QR, 400 QR_EXPIRED, 403 NOT_REGISTERED, 403 SELF_CHECKIN_OFF,
 * 404 NO_APPOINTMENT (walk-ins register at the front desk).
 */
export async function POST(request: NextRequest) {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);
  const locked = await requireActiveEmcr(session, 'check_in');
  if (locked) return locked;

  const limited = await applyRateLimit(request, rateLimiters.api, `patient-checkin:${session.patientId}`);
  if (limited) return limited;

  const body = await readJson(request).catch(() => null);
  const qr = readCheckInQr(body?.qrCode);
  if (!qr) return refuse(400, 'INVALID_QR', 'That isn’t a clinic check-in code. Scan the QR on the clinic’s check-in screen.');

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const linked = await linkedRecords(patient);
    const inScope = (scopedTenantIds(linked.tenantIds, session) ?? []).includes(qr.tenantId.toLowerCase());
    const recordId = inScope ? recordAtClinic(linked, qr.tenantId) : null;
    if (!recordId) {
      return refuse(403, 'NOT_REGISTERED', 'You’re not registered at this clinic yet. Please check in at the front desk.');
    }

    const settings = await getSettings(qr.tenantId);
    if (!settings?.queueSettings?.patientSelfCheckIn) {
      return refuse(403, 'SELF_CHECKIN_OFF', 'This clinic doesn’t take app check-ins. Please check in at the front desk.');
    }
    if (!verifyCheckInCode(qr.tenantId, qr.code)) {
      return refuse(400, 'QR_EXPIRED', 'This check-in code has expired. Scan the code on the clinic’s screen again.');
    }

    const tenantId = qr.tenantId.toLowerCase();
    let entryId = '';
    let status: 'checked-in' | 'already-checked-in' = 'checked-in';

    // An entry (live) at this clinic, on any of this person's records.
    const found = await livePatientQueueRow({ patientIds: linked.patientIds, tenantIds: [tenantId] });

    let entry: { id: string; checkedIn: boolean | null } | null = found;
    if (!entry) {
      const tz = await getTenantTimezone(tenantId);
      const { start, end } = dayRangeInTz(new Date(), tz);
      const appointment = await arrivableAppointmentToday(tenantId, linked.patientIds, { start, end });
      if (!appointment) {
        return refuse(
          404,
          'NO_APPOINTMENT',
          'We couldn’t find an appointment for you here today. Please check in at the front desk.'
        );
      }

      const seated = await getSignInPatient(appointment.patient);
      if (!seated) return refuse(404, 'NO_APPOINTMENT', 'We couldn’t find an appointment for you here today. Please check in at the front desk.');

      const seat = await seatPatientOnce({
        tenantId,
        patient: { id: seated._id, firstName: seated.firstName, lastName: seated.lastName },
        queueType: 'appointment',
        appointmentId: appointment._id,
        doctorId: appointment.doctor,
        checkIn: { method: 'app' },
      }, tz);
      // The desk seated them meanwhile: that entry is the one to check in.
      if (seat.seated) entryId = seat.row.id;
      else entry = seat.live;
    }
    if (entry) {
      entryId = entry.id;
      if (entry.checkedIn) {
        status = 'already-checked-in';
      } else {
        await markQueueCheckedIn(entry.id);
      }
    }

    const row = await getQueueRowById(entryId);
    if (!row) return NextResponse.json({ success: false, error: 'Failed to check in' }, { status: 500 });
    const full = await patientQueueDoc(row, { sameClinic: true });
    const queue: Record<string, any> = { _id: full._id };
    for (const field of ['queueNumber', 'status', 'awayReason', 'checkedIn', 'checkedInAt', 'queuedAt', 'priority', 'doctor', 'room', 'tenantId', 'estimatedWaitTime']) {
      if (full[field] !== undefined) queue[field] = full[field];
    }

    const position =
      row.status === 'waiting'
        ? (await countWaitingAhead(tenantId, { doctor: row.doctorId, priority: row.priority, queuedAt: row.queuedAt })) + 1
        : null;

    if (status === 'checked-in') {
      await createAuditLog({
        userId: session.guardianId ?? session.patientId,
        userEmail: session.email,
        userRole: 'patient',
        tenantId: qr.tenantId,
        action: 'update',
        resource: 'system',
        resourceId: queue._id,
        dataSubject: recordId,
        description: `Patient checked in from the app${session.guardianId ? ' (by a family member)' : ''}: ${queue.queueNumber}`,
        metadata: { checkInMethod: 'app' },
      });
      import('@/lib/automations/queue-notifications')
        .then(({ notifyQueuePositions }) => notifyQueuePositions(tenantId))
        .catch((error) => logger.error('Queue position updates after check-in failed', error as Error));
    }

    return NextResponse.json({
      success: true,
      data: {
        status,
        queue: { ...queue, position, clinic: { tenantId: qr.tenantId, name: (settings as any).clinicName ?? null } },
      },
      message: status === 'checked-in' ? 'You’re checked in.' : 'You’re already checked in.',
    });
  } catch (error) {
    logger.error('Error in patient self check-in', error as Error);
    return NextResponse.json({ success: false, error: 'Check-in failed. Please try again or see the front desk.' }, { status: 500 });
  }
}
