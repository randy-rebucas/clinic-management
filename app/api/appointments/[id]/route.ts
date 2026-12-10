import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import { logRecordOpened } from '@/lib/audit';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId, zShortText, zLongText } from '@/lib/api/validate';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import {
  ACTIVE_APPOINTMENT_STATUSES,
  findDoctorConflict,
  normalizeTime,
  isSlotDuplicateError,
} from '@/lib/appointment-booking';
import {
  AppointmentInputError,
  deleteAppointment,
  getAppointment,
  getAppointmentRow,
  populateAppointments,
  updateAppointment,
  type AppointmentValues,
} from '@/lib/data/appointments';
import { doctorExists } from '@/lib/data/doctors';
import { appointmentStatusWebhook } from '@/lib/webhook-model-hooks';

const STATUSES = ['pending', 'scheduled', 'confirmed', 'rescheduled', 'no-show', 'completed', 'cancelled'] as const;

const updateAppointmentSchema = z.object({
  status: z.enum(STATUSES).optional(),
  doctor: zObjectId.optional(),
  room: zShortText.optional(),
  appointmentDate: z.string().min(1).max(40).optional(),
  appointmentTime: z.string().regex(/^\d{1,2}:\d{2}$/, 'Invalid time').optional(),
  scheduledAt: z.string().max(40).optional(),
  duration: z.coerce.number().int().min(15).max(240).optional(),
  reason: zShortText.optional(),
  notes: zLongText.optional(),
  estimatedWaitTime: z.coerce.number().int().min(0).max(1440).optional(),
  modality: z.enum(['in-person', 'teleconsult']).optional(),
  _skipAutomation: z.boolean().optional(),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'appointments', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Appointment');

    const appointment = await getAppointment(ctx.tenantId, id, { provider: false });
    if (!appointment) return notFound('Appointment');
    after(() =>
      logRecordOpened({
        session: ctx.session,
        tenantId: ctx.tenantId,
        resource: 'appointment',
        resourceId: id,
        patientId: (appointment.patient as { _id?: string } | null)?._id,
        request,
      })
    );
    return NextResponse.json({ success: true, data: appointment });
  } catch (error) {
    console.error('Error fetching appointment:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch appointment' },
      { status: 500 }
    );
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId, tenantObjectId } = ctx;

  const permissionCheck = await requirePermission(session, 'appointments', 'update');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Appointment');

    const parsed = await parseBody(request, updateAppointmentSchema);
    if (isValidationError(parsed)) return parsed;
    const { _skipAutomation, ...fields } = parsed.data;

    const oldAppointment = await getAppointmentRow(tenantId, id);
    if (!oldAppointment) return notFound('Appointment');

    const update: AppointmentValues = {};
    for (const key of ['status', 'room', 'duration', 'reason', 'notes', 'estimatedWaitTime', 'modality'] as const) {
      if (fields[key] !== undefined) (update as Record<string, unknown>)[key] = fields[key];
    }
    if (fields.appointmentTime) {
      const t = normalizeTime(fields.appointmentTime);
      if (!t) return NextResponse.json({ success: false, error: 'Invalid time' }, { status: 400 });
      update.appointmentTime = t;
    }
    for (const key of ['appointmentDate', 'scheduledAt'] as const) {
      if (fields[key]) {
        const d = new Date(fields[key] as string);
        if (isNaN(d.getTime())) return NextResponse.json({ success: false, error: 'Invalid date' }, { status: 400 });
        update[key] = d;
      }
    }
    if (fields.doctor) {
      if (!(await doctorExists(tenantId, fields.doctor.toLowerCase()))) {
        return NextResponse.json(
          { success: false, error: 'Invalid doctor selected. Please select a doctor from this clinic.' },
          { status: 400 }
        );
      }
      update.doctorId = fields.doctor.toLowerCase();
    }

    // Switching to video needs the plan (updateAppointment gives it a room).
    if (fields.modality === 'teleconsult' && oldAppointment.modality !== 'teleconsult') {
      if (oldAppointment.isWalkIn) {
        return NextResponse.json({ success: false, error: 'A walk-in can’t be a video visit.' }, { status: 400 });
      }
      const { checkSubscriptionLimit } = await import('@/lib/subscription-limits');
      const plan = await checkSubscriptionLimit(tenantId, 'useFeature', 'teleconsult');
      if (!plan.allowed) {
        return NextResponse.json({ success: false, error: 'Video visits are part of the Professional and Enterprise plans.' }, { status: 403 });
      }
    }

    const next = { ...oldAppointment, ...update };
    const slotChanged = (['doctorId', 'appointmentDate', 'appointmentTime', 'duration'] as const).some((k) => k in update)
      || (fields.status && !ACTIVE_APPOINTMENT_STATUSES.includes(oldAppointment.status) && ACTIVE_APPOINTMENT_STATUSES.includes(fields.status));
    if (slotChanged && next.doctorId && next.appointmentDate && next.appointmentTime && !next.isWalkIn
      && ACTIVE_APPOINTMENT_STATUSES.includes(next.status)) {
      const conflict = await findDoctorConflict({
        tenantId,
        doctorId: next.doctorId,
        appointmentDate: fields.appointmentDate && /^\d{4}-\d{2}-\d{2}$/.test(fields.appointmentDate)
          ? fields.appointmentDate
          : next.appointmentDate,
        appointmentTime: next.appointmentTime,
        duration: next.duration ?? undefined,
        tz: await getTenantTimezone(tenantId),
        excludeId: id,
      });
      if (conflict) {
        return NextResponse.json(
          { success: false, error: 'The doctor already has an appointment at this time. Please choose another time.' },
          { status: 409 }
        );
      }
    }

    let saved;
    try {
      saved = await updateAppointment(tenantId, id, update);
    } catch (err: any) {
      if (isSlotDuplicateError(err)) {
        return NextResponse.json(
          { success: false, error: 'The doctor already has an appointment at this time. Please choose another time.' },
          { status: 409 }
        );
      }
      throw err;
    }
    if (!saved) return notFound('Appointment');
    if (saved.before.status !== saved.after.status) {
      appointmentStatusWebhook([{ id: saved.after.id, previous: saved.before.status }]);
    }
    const [appointment] = await populateAppointments(tenantId, [saved.after], { provider: false });

    const statusChangedToCancelled = oldAppointment.status !== 'cancelled' && fields.status === 'cancelled';
    if (statusChangedToCancelled) {
      after(() =>
        import('@/lib/automations/waitlist-management').then(({ fillCancelledSlot }) => {
          return fillCancelledSlot(saved.after.id, tenantObjectId)
            .catch((error) => {
              console.error('Error filling cancelled slot from waitlist:', error);
            });
        }).catch((error) => {
          console.error('Error loading waitlist management module:', error);
        })
      );
    }

    const oldStatus = oldAppointment.status;
    const newStatus = fields.status;
    if (oldStatus !== newStatus && newStatus && _skipAutomation !== true) {
      after(() =>
        import('@/lib/automations/queue-from-appointment').then(({ updateQueueFromAppointment }) => {
          return updateQueueFromAppointment({
            appointmentId: saved.after.id,
            patientId: saved.after.patientId,
            newAppointmentStatus: newStatus,
            tenantId: tenantObjectId,
          }).catch((error) => {
            console.error('[Appointment API] Error in queue automation:', error);
          });
        }).catch((error) => {
          console.error('[Appointment API] Error loading queue automation module:', error);
        })
      );
    }

    return NextResponse.json({ success: true, data: appointment });
  } catch (error: any) {
    if (error instanceof AppointmentInputError) {
      return NextResponse.json(
        { success: false, error: 'Invalid appointment data' },
        { status: 400 }
      );
    }
    console.error('Error updating appointment:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update appointment' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'appointments', 'delete');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Appointment');

    if (!(await deleteAppointment(ctx.tenantId, id))) return notFound('Appointment');
    return NextResponse.json({ success: true, data: {} });
  } catch (error) {
    console.error('Error deleting appointment:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete appointment' },
      { status: 500 }
    );
  }
}
