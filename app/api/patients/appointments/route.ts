import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { doctorSummary } from '../_lib/doctor-summary';
import { getTenantContext } from '@/lib/tenant';
import { isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';
import { checkSubscriptionLimit } from '@/lib/subscription-limits';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { weekSummary } from '@/lib/doctors';
import { getSettings } from '@/lib/settings';
import {
  MAX_PENDING_ONLINE_REQUESTS,
  appointmentDayRange,
  nextAppointmentCode,
  normalizeTime,
  timeToMinutes,
  isSlotDuplicateError,
} from '@/lib/appointment-booking';
import { appointmentDoc, createAppointment, doctorsBookedTimes } from '@/lib/data/appointments';
import { getSignInPatient } from '@/lib/data/patient-auth';
import { activeDoctorById, bookableDoctors, bookingDoc, countPendingAppointmentsOf } from '@/lib/data/patient-app-schedule';
import { appointmentCreatedWebhook } from '@/lib/webhook-model-hooks';
import { memberTenantIds } from '../me/_lib/patient-scope';
import { linkedRecords, recordAtClinic } from '../me/_lib/linked-records';
import {
  bookingHorizon,
  bookingRulesFrom,
  bookingWindow,
  clinicClock,
  freeSlots,
  minutesToHHmm,
  type BookableDoctor,
} from '@/lib/booking-slots';
import { requireActiveEmcr } from '@/lib/emcr/activation';
import { checkPatientSlot, sendBookingConfirmation, slotTaken, teleconsultOffered, toPatientBooking } from './_lib/booking';

/**
 * Which of the patient's clinics this request is for: the subdomain's clinic (when the
 * patient belongs to it), else an explicitly requested one, else their first clinic.
 * `clinicIds` is already narrowed to the session's clinic (memberTenantIds). A malformed
 * `tenantId` is a 400 and one outside that scope a 403, as on the /me list routes.
 */
async function resolvePatientClinic(
  clinicIds: string[],
  requested?: string | null
): Promise<string | null | NextResponse> {
  const ids = clinicIds;
  const param = requested?.trim().toLowerCase();
  if (param && !isValidId(param)) {
    return NextResponse.json({ success: false, error: 'Invalid tenantId.' }, { status: 400 });
  }
  if (param && !ids.includes(param)) {
    return NextResponse.json({ success: false, error: 'Not available for this clinic.' }, { status: 403 });
  }
  const ctx = await getTenantContext();
  const host = ctx.tenantId?.toLowerCase();
  if (host) return ids.includes(host) ? host : null;
  if (param) return param;
  return ids[0] ?? null;
}

/**
 * Get available doctors and time slots for patient booking
 */
export async function GET(request: NextRequest) {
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
    // Every clinic this person is registered at (their linked records included).
    const linked = await linkedRecords(patient);

    const searchParams = request.nextUrl.searchParams;
    const date = searchParams.get('date');
    const doctorId = searchParams.get('doctorId');

    const tenantId = await resolvePatientClinic(
      memberTenantIds(linked.tenantIds, sessionData),
      searchParams.get('tenantId')
    );
    if (tenantId instanceof NextResponse) return tenantId;
    if (!tenantId) {
      return NextResponse.json({ success: true, data: { doctors: [] } });
    }

    const tz = await getTenantTimezone(tenantId);
    const clock = clinicClock(tz);
    const horizon = bookingHorizon(clock.today);
    // Opening hours + usual appointment length narrow every doctor's slots.
    const rules = bookingRulesFrom(await getSettings(tenantId));

    const records = await bookableDoctors(tenantId);
    // Patients get computed availability, not the raw schedule (time-off reasons stay private).
    const doctors = records.map(({ schedule, availabilityOverrides, ...doctor }) => ({
      ...doctorSummary(doctor),
      hoursSummary: weekSummary(schedule ?? []),
      bookableDates: horizon.filter((key) => bookingWindow({ schedule, availabilityOverrides }, key, rules)),
    }));

    if (date && doctorId) {
      if (!isValidId(doctorId) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return NextResponse.json({ success: false, error: 'Invalid date or doctor' }, { status: 400 });
      }
      const record = records.find((d) => d._id === doctorId.toLowerCase());
      if (!record || !horizon.includes(date) || !bookingWindow(record, date, rules)) {
        return NextResponse.json({ success: true, data: { availableSlots: [], dayOff: true, doctors } });
      }
      const { start, end } = appointmentDayRange(date, tz);

      const existingAppointments = await doctorsBookedTimes(tenantId, [doctorId], start, end);

      const booked = existingAppointments.flatMap((apt) => {
        const s = timeToMinutes(apt.appointmentTime);
        return s === null ? [] : [{ start: s, duration: apt.duration ?? undefined }];
      });

      // The doctor's slot grid that day inside the clinic's opening hours, today's past slots
      // dropped (clinic time); the POST accepts exactly these (slotRejection), minus what is booked.
      const availableSlots = freeSlots(record, date, clock, booked, rules).map(minutesToHHmm);

      return NextResponse.json({
        success: true,
        data: {
          availableSlots,
          doctors,
        },
      });
    }

    return NextResponse.json({
      success: true,
      data: { doctors, teleconsultAvailable: await teleconsultOffered(tenantId) },
    });
  } catch (error: any) {
    logger.error('Error fetching appointment data for patient', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch appointment data' },
      { status: 500 }
    );
  }
}

const portalBookingSchema = z.object({
  doctorId: zObjectId,
  appointmentDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}/, 'Invalid appointment date.'),
  appointmentTime: z.string().trim().regex(/^\d{2}:\d{2}$/, 'Appointment time must be in HH:mm format.'),
  reason: z.string().trim().max(500).optional(),
  modality: z.enum(['in-person', 'teleconsult']).optional(),
});

/**
 * Create appointment for logged-in patient
 */
export async function POST(request: NextRequest) {
  try {
    const sessionData = await verifyPatientAuth(request);
    if (!sessionData) return patientAuthError(request);
    const locked = await requireActiveEmcr(sessionData, 'booking');
    if (locked) return locked;

    const parsed = await parseBody(request, portalBookingSchema);
    if (isValidationError(parsed)) return parsed;
    const { doctorId, reason } = parsed.data;
    const video = parsed.data.modality === 'teleconsult';
    const appointmentDate = parsed.data.appointmentDate.slice(0, 10);
    const appointmentTime = normalizeTime(parsed.data.appointmentTime);

    const appointmentDateObj = new Date(appointmentDate);
    if (isNaN(appointmentDateObj.getTime()) || !appointmentTime) {
      return NextResponse.json({ success: false, error: 'Invalid appointment date.' }, { status: 400 });
    }

    const signedIn = isValidId(sessionData.patientId) ? await getSignInPatient(sessionData.patientId.toLowerCase()) : null;
    if (!signedIn) {
      return NextResponse.json(
        { success: false, error: 'Patient not found' },
        { status: 404 }
      );
    }
    const linked = await linkedRecords(signedIn);

    // The clinic is the doctor's clinic, and the patient must be registered there.
    const doctor = await activeDoctorById(doctorId);
    // The patient's clinics, narrowed to the session's clinic when it carries one.
    const patientClinics: string[] = memberTenantIds(linked.tenantIds, sessionData);
    if (!doctor?.tenantId || !patientClinics.includes(doctor.tenantId)) {
      return NextResponse.json(
        { success: false, error: 'Doctor not found' },
        { status: 404 }
      );
    }
    const tenantId = doctor.tenantId;
    // Book on this person's record at the doctor's clinic (each clinic keeps its own record).
    const patientId = recordAtClinic(linked, tenantId);
    const patient = patientId ? await getSignInPatient(patientId) : null;
    if (!patient) {
      return NextResponse.json({ success: false, error: 'Doctor not found' }, { status: 404 });
    }
    const ctx = await getTenantContext();
    if (ctx.tenantId && ctx.tenantId.toLowerCase() !== tenantId) {
      return NextResponse.json({ success: false, error: 'Doctor not found' }, { status: 404 });
    }

    // Only a slot the GET could have offered, free for the doctor and for the patient.
    const slot = await checkPatientSlot({ tenantId, doctor: doctor as typeof doctor & BookableDoctor, patientId: patient._id, appointmentDate, appointmentTime });
    if (slot instanceof NextResponse) return slot;
    const { tz, rules } = slot;

    // A pending request holds its slot, so one account can't sit on a doctor's whole day.
    const pending = await countPendingAppointmentsOf(tenantId, patient._id);
    if (pending >= MAX_PENDING_ONLINE_REQUESTS) {
      return NextResponse.json(
        { success: false, error: 'You already have booking requests waiting for the clinic to confirm. Please contact the clinic.' },
        { status: 429 }
      );
    }

    const limitCheck = await checkSubscriptionLimit(tenantId, 'createAppointment');
    if (!limitCheck.allowed) {
      return NextResponse.json(
        { success: false, error: 'The clinic is not accepting online bookings right now. Please contact the clinic.' },
        { status: 403 }
      );
    }

    if (video && !(await teleconsultOffered(tenantId))) {
      return NextResponse.json(
        { success: false, error: 'This clinic isn’t offering video visits. Please book a visit at the clinic.' },
        { status: 403 }
      );
    }

    const appointmentCode = await nextAppointmentCode(tenantId);

    let row;
    try {
      row = await createAppointment(tenantId, {
        patientId: patient._id,
        doctorId: doctor._id,
        appointmentCode,
        appointmentDate: appointmentDateObj,
        appointmentTime,
        duration: rules.slotMinutes,
        status: 'pending', // Requires confirmation from clinic
        reason: reason || 'General Consultation',
        isWalkIn: false,
        modality: video ? 'teleconsult' : 'in-person',
      });
    } catch (err: any) {
      if (isSlotDuplicateError(err)) return slotTaken();
      throw err;
    }
    // Mongoose's save hook sent appointment.created; Postgres has no hook, so it goes out here.
    appointmentCreatedWebhook(appointmentDoc(row));

    const appointment = await bookingDoc(row);

    after(() => sendBookingConfirmation(appointment, tz).catch(console.error));

    logger.info('Patient booked appointment', {
      patientId: sessionData.patientId,
      appointmentCode,
      doctorId,
      appointmentDate,
      appointmentTime,
    });

    return NextResponse.json(
      {
        success: true,
        data: toPatientBooking(appointment, tz),
        message: 'Appointment request submitted successfully. You will receive a confirmation shortly.',
      },
      { status: 201 }
    );
  } catch (error: any) {
    logger.error('Error creating patient appointment', error as Error);
    return NextResponse.json(
      { success: false, error: 'Failed to create appointment' },
      { status: 500 }
    );
  }
}
