import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import logger from '@/lib/logger';
import { createAuditLog } from '@/lib/audit';
import { notifyStaff } from '@/lib/notify';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { combineDateAndTimeInTz, formatInTz } from '@/lib/tz';
import { normalizeTime } from '@/lib/appointment-booking';
import { requireActiveEmcr } from '@/lib/emcr/activation';
import { memberTenantIds } from '../../me/_lib/patient-scope';
import { linkedRecords } from '../../me/_lib/linked-records';
import { checkPatientSlot, sendBookingConfirmation, slotTaken, toPatientBooking } from '../_lib/booking';
import type { BookableDoctor } from '@/lib/booking-slots';
import { getSignInPatient } from '@/lib/data/patient-auth';
import { getDoctorHours } from '@/lib/data/doctors';
import {
  activeDoctorUserIds,
  bookingDoc,
  cancelPatientAppointment,
  isSlotIndexViolation,
  patientAppointmentRow,
  reschedulePatientAppointment,
} from '@/lib/data/patient-app-schedule';
import { appointmentStatusWebhook } from '@/lib/webhook-model-hooks';

/** Closed out: the patient can neither cancel nor move these. */
const CLOSED_STATUSES = ['completed', 'cancelled', 'no-show'];

/** Staff told about a patient's reschedule (with the doctor's own account). */
const FRONT_DESK_ROLES = ['admin', 'owner', 'receptionist'];

/**
 * Cancel an appointment for logged-in patient
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const sessionData = await verifyPatientAuth(request);
    if (!sessionData) return patientAuthError(request);

    const patient = isValidId(sessionData.patientId) ? await getSignInPatient(sessionData.patientId.toLowerCase()) : null;
    if (!patient) {
      return NextResponse.json(
        { success: false, error: 'Patient not found' },
        { status: 404 }
      );
    }
    const linked = await linkedRecords(patient);

    const { id } = await params;
    if (!isValidId(id)) {
      return NextResponse.json({ success: false, error: 'Appointment not found' }, { status: 404 });
    }

    // Only the patient's own appointments (on any linked record) at one of their clinics (the
    // session's clinic, when bound).
    const appointment = await patientAppointmentRow(linked.patientIds, memberTenantIds(linked.tenantIds, sessionData), id);

    if (!appointment) {
      return NextResponse.json(
        { success: false, error: 'Appointment not found' },
        { status: 404 }
      );
    }

    if (CLOSED_STATUSES.includes(appointment.status)) {
      return NextResponse.json(
        { success: false, error: `Cannot cancel an appointment that is already ${appointment.status}` },
        { status: 400 }
      );
    }

    const tenantId = appointment.tenantId!;
    const tz = await getTenantTimezone(tenantId);
    const appointmentDateTime = appointment.appointmentDate
      ? combineDateAndTimeInTz(appointment.appointmentDate, appointment.appointmentTime || '00:00', tz)
      : appointment.scheduledAt;

    if (appointmentDateTime && appointmentDateTime < new Date()) {
      return NextResponse.json(
        { success: false, error: 'Cannot cancel past appointments' },
        { status: 400 }
      );
    }

    // Only while still open: a status staff set meanwhile (completed, no-show) is never overwritten.
    const cancelled = await cancelPatientAppointment(tenantId, appointment.id, `Cancelled by patient on ${new Date().toISOString()}`);
    if (!cancelled) {
      return NextResponse.json(
        { success: false, error: 'This appointment was just changed. Please refresh and try again.' },
        { status: 409 }
      );
    }

    // Mongoose's update hook sent appointment.status_changed; Postgres has none.
    appointmentStatusWebhook([{ id: appointment.id, previous: appointment.status }]);

    logger.info('Patient cancelled appointment', {
      patientId: sessionData.patientId,
      appointmentId: id,
      appointmentCode: appointment.appointmentCode,
    });

    // As a reschedule does: an audit entry, and the front desk and the doctor are told.
    const code: string = appointment.appointmentCode ?? 'an appointment';
    const when = appointment.appointmentDate
      ? slotLabel(appointment.appointmentDate, appointment.appointmentTime || '00:00', tz)
      : 'its scheduled time';
    after(() =>
      createAuditLog({
        userId: sessionData.guardianId ?? sessionData.patientId,
        userEmail: sessionData.email,
        userRole: 'patient',
        tenantId,
        action: 'update',
        resource: 'appointment',
        resourceId: appointment.id,
        dataSubject: appointment.patientId,
        description: `Patient cancelled appointment ${code} on ${when}${sessionData.guardianId ? ' (by a family member)' : ''}`,
        changes: [{ field: 'status', oldValue: appointment.status, newValue: 'cancelled' }],
      })
    );
    after(async () => {
      try {
        const [person, doctorUsers] = await Promise.all([
          getSignInPatient(appointment.patientId),
          appointment.doctorId ? activeDoctorUserIds(tenantId, appointment.doctorId) : Promise.resolve([] as string[]),
        ]);
        const name = `${person?.firstName ?? ''} ${person?.lastName ?? ''}`.trim() || 'A patient';
        await notifyStaff({
          tenantId: String(tenantId),
          audience: { roles: FRONT_DESK_ROLES, userIds: doctorUsers },
          type: 'appointment',
          priority: 'normal',
          title: 'Appointment cancelled by patient',
          message: `${name} cancelled ${code} on ${when}. The slot is free again.`,
          actionUrl: `/appointments/${appointment.id}`,
          sender: { kind: 'system' },
          metadata: { appointmentId: appointment.id },
        });
      } catch (error) {
        logger.error('Staff notification for a patient cancellation failed', error as Error);
      }
    });

    return NextResponse.json({
      success: true,
      message: 'Appointment cancelled successfully',
    });

  } catch (error: any) {
    logger.error('Error cancelling appointment', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to cancel appointment' },
      { status: 500 }
    );
  }
}

const rescheduleSchema = z.object({
  appointmentDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}/, 'Invalid appointment date.'),
  appointmentTime: z.string().trim().regex(/^\d{2}:\d{2}$/, 'Appointment time must be in HH:mm format.'),
});

/** "Mon, Nov 3 at 09:30" in the clinic's timezone. */
function slotLabel(date: Date | string, time: string, tz: string): string {
  return `${formatInTz(date, 'EEE, MMM d', tz)} at ${time}`;
}

/**
 * Move one of the logged-in patient's upcoming appointments to another free slot with the same
 * doctor: PATCH { appointmentDate: "yyyy-MM-dd", appointmentTime: "HH:mm" }. The appointment keeps
 * its id, code, reason and visit type, and goes back to `pending` for the clinic to confirm the
 * new time. The cut-off is the same as cancelling; the slot rules and 409s are the same as booking.
 * Asking for the slot it already has is a no-op success, so a retry after a lost reply is safe.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const sessionData = await verifyPatientAuth(request);
    if (!sessionData) return patientAuthError(request);
    const locked = await requireActiveEmcr(sessionData, 'booking');
    if (locked) return locked;

    const parsed = await parseBody(request, rescheduleSchema);
    if (isValidationError(parsed)) return parsed;
    const appointmentDate = parsed.data.appointmentDate.slice(0, 10);
    const appointmentTime = normalizeTime(parsed.data.appointmentTime);
    const appointmentDateObj = new Date(appointmentDate);
    if (isNaN(appointmentDateObj.getTime()) || !appointmentTime) {
      return NextResponse.json({ success: false, error: 'Invalid appointment date.' }, { status: 400 });
    }

    const signedIn = isValidId(sessionData.patientId) ? await getSignInPatient(sessionData.patientId.toLowerCase()) : null;
    if (!signedIn) {
      return NextResponse.json({ success: false, error: 'Patient not found' }, { status: 404 });
    }
    const linked = await linkedRecords(signedIn);

    const { id } = await params;
    if (!isValidId(id)) {
      return NextResponse.json({ success: false, error: 'Appointment not found' }, { status: 404 });
    }

    // Only the patient's own appointments (on any linked record) at one of their clinics (the
    // session's clinic, when bound), as for cancelling.
    const appointment = await patientAppointmentRow(linked.patientIds, memberTenantIds(linked.tenantIds, sessionData), id);
    if (!appointment) {
      return NextResponse.json({ success: false, error: 'Appointment not found' }, { status: 404 });
    }

    if (CLOSED_STATUSES.includes(appointment.status)) {
      return NextResponse.json(
        { success: false, error: `Cannot reschedule an appointment that is already ${appointment.status}` },
        { status: 400 }
      );
    }
    if (appointment.isWalkIn || !appointment.doctorId || !appointment.appointmentDate || !appointment.appointmentTime) {
      return NextResponse.json(
        { success: false, error: 'This visit can’t be moved in the app. Please contact the clinic.' },
        { status: 400 }
      );
    }

    const tenantId = appointment.tenantId!;
    const { appointmentDate: currentDate, appointmentTime: currentTime } = appointment;
    const tz = await getTenantTimezone(tenantId);
    const currentDay = formatInTz(appointment.appointmentDate, 'yyyy-MM-dd', tz);

    // Already at that slot (e.g. a retry after the reply was lost): nothing to change.
    if (currentDay === appointmentDate && appointment.appointmentTime === appointmentTime) {
      // Populated like a real move's reply, so the app gets one shape either way.
      return NextResponse.json({
        success: true,
        data: toPatientBooking(await bookingDoc(appointment), tz),
        message: 'Your appointment is already at this time.',
      });
    }

    if (combineDateAndTimeInTz(appointment.appointmentDate, appointment.appointmentTime, tz) < new Date()) {
      return NextResponse.json({ success: false, error: 'Cannot reschedule past appointments' }, { status: 400 });
    }

    const hours = await getDoctorHours(tenantId, appointment.doctorId);
    const doctor = hours?.status === 'active' ? { ...hours, _id: hours.id } : null;
    if (!doctor) {
      return NextResponse.json(
        { success: false, error: 'This doctor isn’t taking online bookings right now. Please contact the clinic.' },
        { status: 400 }
      );
    }

    const slot = await checkPatientSlot({
      tenantId,
      doctor: doctor as typeof doctor & BookableDoctor,
      patientId: appointment.patientId,
      appointmentDate,
      appointmentTime,
      duration: appointment.duration ?? undefined,
      excludeId: appointment.id,
    });
    if (slot instanceof NextResponse) return slot;

    const from = slotLabel(currentDate, currentTime, tz);
    const to = slotLabel(appointmentDateObj, appointmentTime, tz);
    const note = `Rescheduled by patient from ${from} to ${to} on ${new Date().toISOString()}`;

    // Only if nobody changed it meanwhile (staff, or the patient on another device).
    let moved;
    try {
      moved = await reschedulePatientAppointment(
        tenantId,
        appointment.id,
        { appointmentDate: currentDate, appointmentTime: currentTime },
        { appointmentDate: appointmentDateObj, appointmentTime, note }
      );
    } catch (err) {
      if (isSlotIndexViolation(err)) return slotTaken();
      throw err;
    }
    if (!moved) {
      return NextResponse.json(
        { success: false, error: 'This appointment was just changed. Please refresh and try again.' },
        { status: 409 }
      );
    }
    // Mongoose's update hook sent appointment.status_changed; Postgres has none.
    if (appointment.status !== 'pending') appointmentStatusWebhook([{ id: appointment.id, previous: appointment.status }]);
    const updated = await bookingDoc(moved);

    const patient = updated.patient as any;
    const code: string = updated.appointmentCode ?? 'an appointment';
    after(() => sendBookingConfirmation(updated, tz, { rescheduled: true }).catch(console.error));
    after(() =>
      createAuditLog({
        userId: sessionData.guardianId ?? sessionData.patientId,
        userEmail: sessionData.email,
        userRole: 'patient',
        tenantId,
        action: 'update',
        resource: 'appointment',
        resourceId: String(updated._id),
        dataSubject: appointment.patientId,
        description: `Patient rescheduled appointment ${code} from ${from} to ${to}${sessionData.guardianId ? ' (by a family member)' : ''}`,
        changes: [
          { field: 'appointmentDate', oldValue: currentDay, newValue: appointmentDate },
          { field: 'appointmentTime', oldValue: currentTime, newValue: appointmentTime },
          ...(appointment.status !== 'pending' ? [{ field: 'status', oldValue: appointment.status, newValue: 'pending' }] : []),
        ],
      })
    );
    after(async () => {
      try {
        const doctorUsers = await activeDoctorUserIds(tenantId, doctor._id);
        const name = `${patient?.firstName ?? ''} ${patient?.lastName ?? ''}`.trim() || 'A patient';
        await notifyStaff({
          tenantId: String(tenantId),
          audience: { roles: FRONT_DESK_ROLES, userIds: doctorUsers },
          type: 'appointment',
          priority: 'high',
          title: 'Appointment rescheduled by patient',
          message: `${name} moved ${code} with Dr. ${doctor.lastName} from ${from} to ${to}. Please confirm the new time.`,
          actionUrl: `/appointments/${updated._id}`,
          sender: { kind: 'system' },
          metadata: { appointmentId: String(updated._id) },
        });
      } catch (error) {
        logger.error('Staff notification for a patient reschedule failed', error as Error);
      }
    });

    logger.info('Patient rescheduled appointment', {
      patientId: sessionData.patientId,
      appointmentId: id,
      appointmentCode: updated.appointmentCode,
      appointmentDate,
      appointmentTime,
    });

    return NextResponse.json({
      success: true,
      data: toPatientBooking(updated, tz),
      message: 'Appointment moved. The clinic will confirm the new time.',
    });
  } catch (error: any) {
    logger.error('Error rescheduling appointment', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to reschedule appointment' }, { status: 500 });
  }
}
