import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import { sendSMS } from '@/lib/sms';
import { isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId, zEmail, zPhone, zPersonName, zIsoDate } from '@/lib/api/validate';
import { normalizePhone } from '@/lib/phone';
import { phoneVariants } from '@/app/api/patients/auth/shared';
import { applyRateLimit, rateLimiters } from '@/lib/middleware/rate-limit';
import { turnstileRejection } from '@/lib/turnstile';
import { resolvePublicTenant } from '@/lib/public-tenant';
import { phoneProofMatches, phoneProofRequiredResponse, publicPhoneProofRequired } from '@/lib/public-phone-proof';
import { setSmsPreference } from '@/lib/sms-preferences';
import { clinicPatientByEmailAndPhone, createClinicPatient } from '@/lib/data/patients';
import { appointmentDoc, countPendingOnlineRequests, createAppointment, doctorsBookedTimes } from '@/lib/data/appointments';
import { getDoctorHours, listDoctorSummaries } from '@/lib/data/doctors';
import { appointmentCreatedWebhook, patientCreatedWebhook } from '@/lib/webhook-model-hooks';
import { checkSubscriptionLimit } from '@/lib/subscription-limits';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { getSettings } from '@/lib/settings';
import {
  MAX_PENDING_ONLINE_REQUESTS,
  appointmentDayRange,
  findDoctorConflict,
  nextAppointmentCode,
  normalizeTime,
  timeToMinutes,
  isSlotDuplicateError,
} from '@/lib/appointment-booking';
import {
  BOOKING_HORIZON_DAYS,
  bookingRulesFrom,
  bookingWindow,
  clinicClock,
  freeSlotsAnyDoctor,
  minutesToHHmm,
  slotRejection,
  type BookedTime,
} from '@/lib/booking-slots';
import { type IdLike } from '@/lib/db/ids';

// Public endpoint for patient online booking (no authentication required)
export async function GET(request: NextRequest) {
  const limited = await applyRateLimit(request, rateLimiters.public);
  if (limited) return limited;

  try {
    const searchParams = request.nextUrl.searchParams;
    const date = searchParams.get('date');
    const doctorId = searchParams.get('doctorId');

    const publicTenantId = await resolvePublicTenant(searchParams.get('tenantId'));
    if (!publicTenantId) {
      return NextResponse.json({ success: false, error: 'Clinic not found' }, { status: 404 });
    }
    const tenantId = String(publicTenantId);

    const records = await listDoctorSummaries(tenantId, { statuses: ['active'], withHours: true });
    // Visitors get computed slots, never a doctor's raw schedule or time-off entries.
    const doctors = records.map(({ id, firstName, lastName, specialization }) => ({
      _id: id,
      firstName,
      lastName,
      ...(specialization ? { specialization } : {}),
    }));

    if (date) {
      if ((doctorId && !isValidId(doctorId)) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return NextResponse.json({ success: false, error: 'Invalid date or doctor' }, { status: 400 });
      }
      // With a doctor: that doctor's free slots. Without one: slots where any doctor is free.
      const candidates = (doctorId ? records.filter((d) => d.id === doctorId.toLowerCase()) : records).map((d) => ({
        ...d,
        _id: d.id,
      }));
      if (doctorId || candidates.length > 0) {
        const tz = await getTenantTimezone(tenantId);
        const clock = clinicClock(tz);
        const rules = bookingRulesFrom(await getSettings(tenantId));
        const open = candidates.filter((d) => bookingWindow(d, date, rules) && date >= clock.today);

        const booked = new Map<string, BookedTime[]>();
        if (open.length > 0) {
          const { start, end } = appointmentDayRange(date, tz);
          const existing = await doctorsBookedTimes(tenantId, open.map((d) => d.id), start, end);
          for (const apt of existing) {
            const s = timeToMinutes(apt.appointmentTime);
            if (s === null) continue;
            booked.set(apt.doctorId, [...(booked.get(apt.doctorId) ?? []), { start: s, duration: apt.duration ?? undefined }]);
          }
        }

        const availableSlots = freeSlotsAnyDoctor(
          open.map((d) => ({ doctor: d, booked: booked.get(d.id) ?? [] })),
          date,
          clock,
          rules
        ).map(minutesToHHmm);

        return NextResponse.json({
          success: true,
          data: {
            availableSlots,
            doctors,
            slotMinutes: rules.slotMinutes,
          },
        });
      }
    }

    return NextResponse.json({
      success: true,
      data: { doctors },
    });
  } catch (error: any) {
    console.error('Error fetching public appointment data:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch appointment data' },
      { status: 500 }
    );
  }
}

const publicBookingSchema = z.object({
  patientEmail: zEmail,
  patientPhone: zPhone,
  patientFirstName: zPersonName,
  patientLastName: zPersonName,
  doctorId: zObjectId,
  appointmentDate: zIsoDate,
  appointmentTime: z.string().regex(/^\d{1,2}:\d{2}$/, 'Invalid time'),
  reason: z.string().trim().max(1000).optional(),
  dateOfBirth: zIsoDate.refine((value) => value <= new Date().toISOString().slice(0, 10), 'Invalid date').optional(),
  sex: z.enum(['male', 'female', 'other']).optional(),
  tenantId: zObjectId.optional(),
  turnstileToken: z.string().max(2048).optional(),
  phoneProof: z.string().max(512).optional(),
  smsPromoConsent: z.boolean().optional(),
});

const SLOT_TAKEN = 'This time slot is already booked. Please choose another time.';

// Public endpoint for patient booking (no authentication required)
export async function POST(request: NextRequest) {
  const ipLimited = await applyRateLimit(request, rateLimiters.publicWrite);
  if (ipLimited) return ipLimited;

  try {
    const parsed = await parseBody(request, publicBookingSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    const publicTenantId = await resolvePublicTenant(body.tenantId);
    if (!publicTenantId) {
      return NextResponse.json({ success: false, error: 'Clinic not found' }, { status: 404 });
    }

    const appointmentTime = normalizeTime(body.appointmentTime);
    if (!appointmentTime) {
      return NextResponse.json({ success: false, error: 'Invalid time' }, { status: 400 });
    }

    const phone = normalizePhone(body.patientPhone);
    if (!phone) {
      return NextResponse.json({ success: false, error: 'Invalid phone number' }, { status: 400 });
    }

    // A proven number already passed the captcha to get its code, and captcha tokens work once.
    const tenantId = String(publicTenantId);
    const proven = phoneProofMatches(body.phoneProof, phone, publicTenantId, 'booking');
    if (!proven) {
      if (publicPhoneProofRequired()) return phoneProofRequiredResponse();
      const captchaRejected = await turnstileRejection(request, body.turnstileToken);
      if (captchaRejected) return captchaRejected;
      const unprovenLimited =
        (await applyRateLimit(request, rateLimiters.publicUnprovenClinic, String(tenantId))) ||
        (await applyRateLimit(request, rateLimiters.publicUnprovenGlobal, 'all'));
      if (unprovenLimited) return unprovenLimited;
    }

    const doctorRow = await getDoctorHours(tenantId, body.doctorId.toLowerCase());
    const doctor = doctorRow?.status === 'active' ? { ...doctorRow, _id: doctorRow.id } : null;
    if (!doctor) {
      return NextResponse.json(
        { success: false, error: 'Invalid doctor selected. Please select a doctor from this clinic.' },
        { status: 400 }
      );
    }

    // Only a slot the GET could have offered: clinic open, doctor working, on the grid, not past.
    const tz = await getTenantTimezone(tenantId);
    const rules = bookingRulesFrom(await getSettings(tenantId));
    const rejection = slotRejection(doctor, body.appointmentDate, timeToMinutes(appointmentTime), clinicClock(tz), rules);
    if (rejection) {
      const error = {
        past: 'Please choose a future date and time.',
        'beyond-horizon': `Appointments can only be booked up to ${BOOKING_HORIZON_DAYS} days ahead.`,
        'not-working': 'The clinic or doctor is not available at that time. Please choose another time.',
        'off-grid': 'Please choose one of the offered appointment times.',
      }[rejection];
      return NextResponse.json({ success: false, error }, { status: 400 });
    }

    const conflict = await findDoctorConflict({
      tenantId,
      doctorId: body.doctorId,
      appointmentDate: body.appointmentDate,
      appointmentTime,
      duration: rules.slotMinutes,
      tz,
    });
    if (conflict) {
      return NextResponse.json({ success: false, error: SLOT_TAKEN }, { status: 409 });
    }

    // After the slot checks, so losing a slot doesn't use up one of the day's attempts.
    const phoneLimited = await applyRateLimit(request, rateLimiters.publicWritePhone, phone);
    if (phoneLimited) return phoneLimited;

    // Durable backstop to the rate limits: pending slots block real patients, so one number
    // can't hold more than a few at once. The note line is written below.
    const pendingForPhone = await countPendingOnlineRequests(tenantId, phone);
    if (pendingForPhone >= MAX_PENDING_ONLINE_REQUESTS) {
      return NextResponse.json(
        { success: false, error: 'You already have booking requests waiting for the clinic to confirm. Please contact the clinic.' },
        { status: 429 }
      );
    }

    const limitCheck = await checkSubscriptionLimit(tenantId, 'createAppointment');
    if (!limitCheck.allowed) {
      return NextResponse.json(
        { success: false, error: 'This clinic is not accepting online bookings right now. Please contact the clinic.' },
        { status: 403 }
      );
    }

    // An existing patient is reused only when both email and phone match, so typing someone
    // else's email can't file a booking under their record; otherwise a new (self-registered)
    // record is created for staff to merge. Existing records are never modified from this
    // unauthenticated endpoint. The booking stays "pending" until staff confirm it.
    let patient = await clinicPatientByEmailAndPhone(tenantId, body.patientEmail, phoneVariants(phone));
    if (!patient) {
      // A new record needs a birth date and sex (staff used to fill them in at confirmation;
      // the record now requires them). The form always asks, so this doesn't reveal who is a patient.
      if (!body.dateOfBirth || !body.sex) {
        return NextResponse.json(
          { success: false, error: 'Please enter your date of birth and sex.' },
          { status: 400 }
        );
      }
      const patientLimit = await checkSubscriptionLimit(tenantId, 'createPatient');
      if (!patientLimit.allowed) {
        return NextResponse.json(
          { success: false, error: 'This clinic is not accepting online bookings right now. Please contact the clinic.' },
          { status: 403 }
        );
      }
      const created = await createClinicPatient(
        tenantId,
        {
          firstName: body.patientFirstName,
          lastName: body.patientLastName,
          email: body.patientEmail,
          phone,
          dateOfBirth: body.dateOfBirth,
          sex: body.sex,
        },
        { selfRegistered: true }
      );
      // Mongoose's save hook sent patient.created; Postgres has no hook, so it goes out here.
      patientCreatedWebhook(created);
      patient = { id: created._id, firstName: body.patientFirstName, lastName: body.patientLastName, phone };
    }

    const bookingNote = [
      'Online booking request.',
      `Submitted name: ${body.patientFirstName} ${body.patientLastName}`,
      `Submitted phone: ${phone}`,
    ].join('\n');

    let appointment;
    try {
      appointment = await createAppointment(tenantId, {
        patientId: patient.id,
        doctorId: doctor.id,
        appointmentCode: await nextAppointmentCode(tenantId),
        appointmentDate: new Date(body.appointmentDate),
        appointmentTime,
        duration: rules.slotMinutes,
        status: 'pending',
        reason: body.reason,
        notes: bookingNote,
        isWalkIn: false,
      });
    } catch (err: any) {
      if (isSlotDuplicateError(err)) {
        return NextResponse.json({ success: false, error: SLOT_TAKEN }, { status: 409 });
      }
      throw err;
    }
    // Mongoose's save hook sent appointment.created; Postgres has no hook, so it goes out here.
    appointmentCreatedWebhook(appointmentDoc(appointment));

    if (proven && body.smsPromoConsent) {
      after(() =>
        setSmsPreference({ phone, tenantId: publicTenantId, promoOptIn: true, source: 'booking' }).catch(console.error)
      );
    }

    // Send only to the number submitted with this request, never to a stored number.
    after(() =>
      sendBookingConfirmation({
        tenantId: publicTenantId,
        appointmentCode: appointment.appointmentCode ?? undefined,
        appointmentDate: body.appointmentDate,
        appointmentTime,
        doctor,
        phone,
      }).catch(console.error)
    );

    return NextResponse.json(
      {
        success: true,
        data: {
          appointmentCode: appointment.appointmentCode,
          appointmentDate: appointment.appointmentDate,
          appointmentTime: appointment.appointmentTime,
          status: appointment.status,
          doctor: { firstName: doctor.firstName, lastName: doctor.lastName },
        },
        message: 'Appointment request submitted successfully. You will receive a confirmation shortly.',
      },
      { status: 201 }
    );
  } catch (error: any) {
    console.error('Error creating public appointment:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create appointment' },
      { status: 500 }
    );
  }
}

async function sendBookingConfirmation(info: {
  tenantId: IdLike;
  appointmentCode?: string;
  appointmentDate: string;
  appointmentTime: string;
  doctor: any;
  phone: string;
}) {
  const [hours, minutes] = info.appointmentTime.split(':').map(Number);
  const displayTime = hours >= 12
    ? `${hours % 12 || 12}:${minutes.toString().padStart(2, '0')} PM`
    : `${hours}:${minutes.toString().padStart(2, '0')} AM`;

  const message = `Your appointment request (${info.appointmentCode}) is pending confirmation. Date: ${info.appointmentDate} at ${displayTime}${info.doctor ? ` with Dr. ${info.doctor.firstName} ${info.doctor.lastName}` : ''}. You will receive a confirmation shortly.`;

  await sendSMS({ tenantId: info.tenantId, category: 'transactional', template: 'booking-request', to: info.phone, message }).catch((error) => {
    console.error('Failed to send booking confirmation SMS:', error);
  });
}
