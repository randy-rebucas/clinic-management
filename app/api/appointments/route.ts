import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import { requirePermission } from '@/app/lib/auth-helpers';
import { getSettings } from '@/lib/settings';
import { Types } from 'mongoose';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId, zShortText, zLongText } from '@/lib/api/validate';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import {
  appointmentDayRange,
  findDoctorConflict,
  nextAppointmentCode,
  nextWalkInNumber,
  normalizeTime,
  isSlotDuplicateError,
} from '@/lib/appointment-booking';
import {
  AppointmentInputError,
  appointmentDoc,
  createAppointment,
  listAppointments,
  patientAtClinic,
  populateAppointments,
  type AppointmentListQuery,
  type AppointmentStatus,
  type AppointmentValues,
} from '@/lib/data/appointments';
import { doctorExists } from '@/lib/data/doctors';
import { appointmentCreatedWebhook } from '@/lib/webhook-model-hooks';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

const STATUSES = ['pending', 'scheduled', 'confirmed', 'rescheduled', 'no-show', 'completed', 'cancelled'] as const;

const createAppointmentSchema = z.object({
  patient: zObjectId,
  doctor: z.union([zObjectId, z.literal('')]).optional().transform((v) => v || undefined),
  room: zShortText.optional(),
  appointmentDate: z.string().min(1).max(40).optional(),
  appointmentTime: z.string().regex(/^\d{1,2}:\d{2}$/, 'Invalid time').optional().or(z.literal('').transform(() => undefined)),
  scheduledAt: z.string().max(40).optional(),
  duration: z.coerce.number().int().min(15).max(240).optional(),
  reason: zShortText.optional(),
  notes: zLongText.optional(),
  status: z.enum(STATUSES).optional(),
  isWalkIn: z.boolean().optional(),
  estimatedWaitTime: z.coerce.number().int().min(0).max(1440).optional(),
  modality: z.enum(['in-person', 'teleconsult']).optional(),
});

function parseDateInput(value: string | null | undefined): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return isNaN(d.getTime()) ? undefined : d;
}

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'appointments', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const date = searchParams.get('date');
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');
    const doctorId = searchParams.get('doctorId');
    const patientId = searchParams.get('patientId');
    const status = searchParams.get('status');
    const isWalkIn = searchParams.get('isWalkIn');
    const room = searchParams.get('room');
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '', 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const page = Math.max(parseInt(searchParams.get('page') || '1', 10) || 1, 1);

    const query: AppointmentListQuery = { limit, offset: (page - 1) * limit };
    if (date) {
      const tz = await getTenantTimezone(tenantId);
      const { start, end } = appointmentDayRange(date, tz);
      query.dateFrom = start;
      query.dateTo = end;
    } else if (startDate || endDate) {
      query.dateFrom = parseDateInput(startDate);
      query.dateTo = parseDateInput(endDate);
    }
    if (doctorId) {
      if (!isValidId(doctorId)) return NextResponse.json({ success: true, data: [] });
      query.doctorId = doctorId;
    }
    if (patientId) {
      if (!isValidId(patientId)) return NextResponse.json({ success: true, data: [] });
      query.patientId = patientId;
    }
    if (status) {
      query.statuses = status.split(',').filter((s): s is AppointmentStatus => (STATUSES as readonly string[]).includes(s));
    }
    if (isWalkIn !== null && isWalkIn !== undefined) {
      query.isWalkIn = isWalkIn === 'true';
    }
    if (room) {
      query.room = room;
    }

    const { rows: appointments, total } = await listAppointments(tenantId, query);

    return NextResponse.json({
      success: true,
      data: appointments,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error: any) {
    console.error('Error fetching appointments:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch appointments' },
      { status: 500 }
    );
  }
}

const SLOT_TAKEN = 'The doctor already has an appointment at this time. Please choose another time.';

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId, tenantObjectId } = ctx;

  const permissionCheck = await requirePermission(session, 'appointments', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const parsed = await parseBody(request, createAppointmentSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    const { checkSubscriptionLimit } = await import('@/lib/subscription-limits');
    const limitCheck = await checkSubscriptionLimit(tenantId, 'createAppointment');
    if (!limitCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: limitCheck.reason || 'Subscription limit exceeded',
          limit: limitCheck.limit,
          current: limitCheck.current,
          remaining: limitCheck.remaining,
        },
        { status: 403 }
      );
    }

    if (body.modality === 'teleconsult') {
      if (body.isWalkIn) {
        return NextResponse.json({ success: false, error: 'A walk-in can’t be a video visit.' }, { status: 400 });
      }
      const teleconsultCheck = await checkSubscriptionLimit(tenantId, 'useFeature', 'teleconsult');
      if (!teleconsultCheck.allowed) {
        return NextResponse.json({ success: false, error: 'Video visits are part of the Professional and Enterprise plans.' }, { status: 403 });
      }
    }

    if (body.doctor) {
      if (!(await doctorExists(tenantId, body.doctor.toLowerCase()))) {
        return NextResponse.json(
          { success: false, error: 'Invalid doctor selected. Please select a doctor from this clinic.' },
          { status: 400 }
        );
      }
    }

    if (!(await patientAtClinic(tenantId, body.patient))) {
      return NextResponse.json(
        { success: false, error: 'Invalid patient selected. Please select a patient from this clinic.' },
        { status: 400 }
      );
    }

    const settings = await getSettings(tenantId);
    const tz = await getTenantTimezone(tenantId);
    const duration = body.duration || settings.appointmentSettings?.defaultDuration || 30;
    const appointmentTime = body.appointmentTime ? normalizeTime(body.appointmentTime) || undefined : undefined;
    const appointmentDate = parseDateInput(body.appointmentDate);
    const scheduledAt = parseDateInput(body.scheduledAt);

    if (body.appointmentDate && !appointmentDate) {
      return NextResponse.json({ success: false, error: 'Invalid appointment date' }, { status: 400 });
    }

    const status = body.status || 'scheduled';
    if (body.doctor && appointmentDate && appointmentTime && !body.isWalkIn && !['cancelled', 'completed', 'no-show'].includes(status)) {
      const conflict = await findDoctorConflict({
        tenantId,
        doctorId: body.doctor,
        appointmentDate: body.appointmentDate && /^\d{4}-\d{2}-\d{2}$/.test(body.appointmentDate)
          ? body.appointmentDate
          : appointmentDate,
        appointmentTime,
        duration,
        tz,
      });
      if (conflict) {
        return NextResponse.json({ success: false, error: SLOT_TAKEN }, { status: 409 });
      }
    }

    const isWalkIn = !!body.isWalkIn;
    const values: AppointmentValues & { patientId: string } = {
      patientId: body.patient.toLowerCase(),
      doctorId: body.doctor ? body.doctor.toLowerCase() : undefined,
      room: body.modality === 'teleconsult' ? undefined : body.room,
      modality: body.modality ?? 'in-person',
      appointmentDate,
      appointmentTime,
      scheduledAt,
      duration,
      reason: body.reason,
      notes: body.notes ?? '',
      status,
      isWalkIn,
      estimatedWaitTime: body.estimatedWaitTime,
      appointmentCode: await nextAppointmentCode(tenantId),
      createdById: session.userId,
    };

    // Walk-in numbers are always allocated server-side; a client-computed number races.
    if (isWalkIn) {
      values.queueNumber = await nextWalkInNumber(tenantId, tz, appointmentDate || new Date());
    }

    let row;
    try {
      row = await createAppointment(tenantId, values);
    } catch (err: any) {
      if (isSlotDuplicateError(err)) {
        return NextResponse.json({ success: false, error: SLOT_TAKEN }, { status: 409 });
      }
      throw err;
    }
    // Mongoose's save hook sent appointment.created; Postgres has no hook, so it goes out here.
    appointmentCreatedWebhook(appointmentDoc(row));
    const [appointment] = await populateAppointments(tenantId, [row], { provider: false });

    if (appointment.patient && settings?.automationSettings?.autoInsuranceVerification) {
      const { autoVerifyInsuranceForAppointment } = await import('@/lib/automations/insurance-verification');
      after(() => autoVerifyInsuranceForAppointment(row.id, tenantId).catch(console.error));
    }

    if (!appointment.doctor && !appointment.provider && settings?.automationSettings?.autoSmartAssignment) {
      const { assignDoctorToAppointment } = await import('@/lib/automations/smart-assignment');
      assignDoctorToAppointment({
        appointmentId: row.id,
        patientId: row.patientId,
        appointmentDate: (row.appointmentDate || row.scheduledAt)!,
        appointmentTime: row.appointmentTime || '09:00',
        reason: row.reason ?? undefined,
        tenantId: tenantObjectId,
      }).catch((error) => {
        console.error('Error in smart appointment assignment:', error);
      });
    }

    return NextResponse.json(
      { success: true, data: appointment },
      { status: 201 }
    );
  } catch (error: any) {
    console.error('Error creating appointment:', error);
    if (error instanceof AppointmentInputError) {
      return NextResponse.json(
        { success: false, error: 'Invalid appointment data' },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { success: false, error: 'Failed to create appointment' },
      { status: 500 }
    );
  }
}
