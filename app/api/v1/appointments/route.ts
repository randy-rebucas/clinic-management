import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiKey, isApiError, apiError, pageParams, pageOf, parseApiBody } from '@/lib/api-keys';
import { getSettings } from '@/lib/settings';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { findDoctorConflict, isSlotDuplicateError, nextAppointmentCode, normalizeTime } from '@/lib/appointment-booking';
import { serializeAppointment } from '@/lib/public-api';
import {
  AppointmentInputError,
  apiListAppointments,
  appointmentDoc,
  createAppointment,
  patientAtClinic,
  type AppointmentStatus,
} from '@/lib/data/appointments';
import { doctorExists } from '@/lib/data/doctors';
import { appointmentCreatedWebhook } from '@/lib/webhook-model-hooks';

const STATUSES = ['pending', 'scheduled', 'confirmed', 'rescheduled', 'no-show', 'completed', 'cancelled'] as const;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GET /api/v1/appointments — newest first.
 * Query: limit, cursor, date_from / date_to (YYYY-MM-DD, inclusive), status, patient_id, doctor_id.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireApiKey(request, 'appointments:read');
  if (isApiError(ctx)) return ctx;
  const page = pageParams(request);
  if (page instanceof NextResponse) return page;

  const sp = request.nextUrl.searchParams;
  const q: Parameters<typeof apiListAppointments>[1] = { before: page.after ? String(page.after) : null, take: page.limit + 1 };

  const from = sp.get('date_from');
  const to = sp.get('date_to');
  if ((from && !YMD.test(from)) || (to && !YMD.test(to))) return apiError(400, 'invalid_parameter', 'date_from and date_to use YYYY-MM-DD.');
  if (from) q.dateFrom = new Date(`${from}T00:00:00Z`);
  if (to) q.dateTo = new Date(`${to}T23:59:59.999Z`);
  const status = sp.get('status');
  if (status) {
    if (!(STATUSES as readonly string[]).includes(status)) return apiError(400, 'invalid_parameter', `status must be one of ${STATUSES.join(', ')}.`);
    q.status = status as AppointmentStatus;
  }
  for (const [param, field] of [['patient_id', 'patientId'], ['doctor_id', 'doctorId']] as const) {
    const v = sp.get(param);
    if (v) {
      if (!/^[a-f0-9]{24}$/i.test(v)) return apiError(400, 'invalid_parameter', `${param} is not a valid id.`);
      q[field] = v;
    }
  }

  const [rows, tz] = await Promise.all([apiListAppointments(ctx.tenantId, q), getTenantTimezone(ctx.tenantId)]);
  return NextResponse.json(pageOf(rows.map((a) => serializeAppointment(a, tz)), page.limit));
}

const zId = z.string().regex(/^[a-f0-9]{24}$/i, 'Not a valid id');

const CreateSchema = z.object({
  patient_id: zId,
  doctor_id: zId,
  date: z.string().regex(YMD, 'Use YYYY-MM-DD'),
  time: z.string().regex(/^\d{1,2}:\d{2}$/, 'Use HH:mm (24-hour)'),
  duration_minutes: z.number().int().min(15).max(240).optional(),
  reason: z.string().trim().max(500).optional(),
  status: z.enum(['pending', 'scheduled', 'confirmed']).optional(),
});

/** POST /api/v1/appointments — book an in-person appointment with a doctor. 409 when the slot is taken. */
export async function POST(request: NextRequest) {
  const ctx = await requireApiKey(request, 'appointments:write');
  if (isApiError(ctx)) return ctx;
  const parsed = await parseApiBody(request, CreateSchema);
  if (parsed instanceof NextResponse) return parsed;
  const b = parsed.data;

  const appointmentTime = normalizeTime(b.time);
  if (!appointmentTime) return apiError(400, 'validation_failed', 'time: not a valid time of day');
  const appointmentDate = new Date(`${b.date}T00:00:00Z`);
  if (Number.isNaN(appointmentDate.getTime())) return apiError(400, 'validation_failed', 'date: not a real date');

  const { checkSubscriptionLimit } = await import('@/lib/subscription-limits');
  const limit = await checkSubscriptionLimit(ctx.tenantId, 'createAppointment');
  if (!limit.allowed) return apiError(403, 'plan_limit', limit.reason || 'The clinic has reached its plan’s appointment limit.');

  const [doctor, patient] = await Promise.all([
    doctorExists(ctx.tenantId, b.doctor_id.toLowerCase()),
    patientAtClinic(ctx.tenantId, b.patient_id),
  ]);
  if (!doctor) return apiError(404, 'not_found', 'No such doctor in this clinic.');
  if (!patient) return apiError(404, 'not_found', 'No such patient in this clinic.');

  const [settings, tz] = await Promise.all([getSettings(ctx.tenantId), getTenantTimezone(ctx.tenantId)]);
  const duration = b.duration_minutes || settings.appointmentSettings?.defaultDuration || 30;

  const conflict = await findDoctorConflict({ tenantId: ctx.tenantId, doctorId: b.doctor_id, appointmentDate: b.date, appointmentTime, duration, tz });
  if (conflict) return apiError(409, 'slot_taken', 'The doctor already has an appointment at this time.');

  let row;
  try {
    row = await createAppointment(ctx.tenantId, {
      patientId: b.patient_id.toLowerCase(),
      doctorId: b.doctor_id.toLowerCase(),
      modality: 'in-person',
      appointmentDate,
      appointmentTime,
      duration,
      reason: b.reason,
      notes: '',
      status: b.status ?? 'scheduled',
      isWalkIn: false,
      appointmentCode: await nextAppointmentCode(ctx.tenantId),
    });
  } catch (error: any) {
    if (isSlotDuplicateError(error)) return apiError(409, 'slot_taken', 'The doctor already has an appointment at this time.');
    if (error instanceof AppointmentInputError) return apiError(400, 'validation_failed', 'The appointment is not valid.');
    throw error;
  }

  // Mongoose's save hook sent appointment.created; Postgres has no hook, so it goes out here.
  const doc = appointmentDoc(row);
  appointmentCreatedWebhook(doc);
  return NextResponse.json(serializeAppointment(doc, tz), { status: 201 });
}
