import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { AvailabilityOverride, WeeklyScheduleEntry } from '@/lib/db/schema';
import { getDoctorHours, updateDoctor } from '@/lib/data/doctors';
import { getPermissionChecker, hasPermission, refuseAccess } from '@/app/lib/auth-helpers';
import { myDoctorProfileId } from '@/lib/doctor-access';
import { WEEKDAY_LONG, hoursProblems, toMin } from '@/lib/doctors';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { scheduleEntrySchema, availabilityOverrideSchema } from '../../_lib/doctor-input';
import { doctorChanges, doctorLabel, logDoctorChange } from '../../_lib/doctor-audit';

const scheduleUpdateSchema = z.object({
  schedule: z.array(scheduleEntrySchema).max(50).optional(),
  availabilityOverrides: z.array(availabilityOverrideSchema).max(500).optional(),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Hours are read by the roster (doctors:read) and by booking (appointments:read).
  const can = await getPermissionChecker(session);
  if (!can('doctors', 'read') && !can('appointments', 'read')) {
    return refuseAccess(session, 'Unauthorized', 'doctors');
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Doctor');
    const searchParams = request.nextUrl.searchParams;
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');

    const doctor = await getDoctorHours(tenantId, id);

    if (!doctor) {
      return notFound('Doctor');
    }

    const scheduleData = {
      weeklySchedule: doctor.schedule || [],
      availabilityOverrides: doctor.availabilityOverrides || [],
    };

    if (startDate && endDate) {
      const start = new Date(startDate);
      const end = new Date(endDate);

      scheduleData.availabilityOverrides = (doctor.availabilityOverrides || []).filter(
        (override) => {
          const overrideDate = new Date(override.date);
          return overrideDate >= start && overrideDate <= end;
        }
      );
    }

    return NextResponse.json({ success: true, data: scheduleData });
  } catch (error: any) {
    console.error('Error fetching doctor schedule:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch doctor schedule' },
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
  const { session, tenantId } = ctx;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Doctor');

    // Whoever manages doctors (doctors:update) may change anyone's hours; a doctor their own.
    if (!(await hasPermission(session, 'doctors', 'update'))) {
      const mine = await myDoctorProfileId(tenantId, session.userId);
      if (mine !== id) {
        return refuseAccess(session, 'Only the doctor themselves or someone who manages doctors can change these hours.', 'doctors', 'update');
      }
    }

    const parsed = await parseBody(request, scheduleUpdateSchema);
    if (isValidationError(parsed)) return parsed;

    if (parsed.data.schedule) {
      const days = parsed.data.schedule.map((s) => s.dayOfWeek);
      if (new Set(days).size !== days.length) {
        return NextResponse.json({ success: false, error: 'Each weekday can have one set of hours.' }, { status: 400 });
      }
      const problems = hoursProblems(parsed.data.schedule);
      const first = Object.keys(problems)[0];
      if (first !== undefined) {
        return NextResponse.json({ success: false, error: `${WEEKDAY_LONG[Number(first)]}: ${problems[Number(first)]}` }, { status: 400 });
      }
    }
    const badOverride = parsed.data.availabilityOverrides?.find(
      (o) => o.isAvailable && o.startTime && o.endTime && (toMin(o.endTime) ?? 0) <= (toMin(o.startTime) ?? 0)
    );
    if (badOverride) {
      return NextResponse.json({ success: false, error: 'Changed hours must end after they start.' }, { status: 400 });
    }

    const update: { schedule?: WeeklyScheduleEntry[]; availabilityOverrides?: AvailabilityOverride[] } = {};
    if (parsed.data.schedule !== undefined) update.schedule = parsed.data.schedule;
    if (parsed.data.availabilityOverrides !== undefined) update.availabilityOverrides = parsed.data.availabilityOverrides;

    const before = await getDoctorHours(tenantId, id);
    if (!before) {
      return notFound('Doctor');
    }

    const updated = await updateDoctor(tenantId, id, update);
    if (!updated) {
      return notFound('Doctor');
    }
    const doctor = {
      _id: updated._id,
      schedule: updated.schedule,
      availabilityOverrides: updated.availabilityOverrides,
      status: updated.status,
    };

    const after: Record<string, any> = doctor;
    const changes = await doctorChanges(before, Object.fromEntries(Object.keys(update).map((k) => [k, after[k]])));
    if (changes.length) {
      const what = changes.map((c) => (c.field === 'weeklyHours' ? 'weekly hours' : 'time off')).join(' and ');
      await logDoctorChange(ctx, request, {
        action: 'update',
        doctorId: doctor._id,
        description: `Changed the ${what} of ${doctorLabel(before)}`,
        changes,
      });
    }

    return NextResponse.json({ success: true, data: doctor });
  } catch (error: any) {
    console.error('Error updating doctor schedule:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update doctor schedule' },
      { status: 500 }
    );
  }
}
