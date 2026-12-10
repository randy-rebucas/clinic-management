import type { Types } from 'mongoose';
import { dayRangeInTz, formatInTz, combineDateAndTimeInTz } from '@/lib/tz';
import {
  SlotTakenError,
  doctorsBookedTimes,
  nextAppointmentCode as nextCode,
  nextWalkInNumber as nextWalkIn,
} from '@/lib/data/appointments';

/** Statuses that occupy a doctor's time slot. */
export const ACTIVE_APPOINTMENT_STATUSES = ['pending', 'scheduled', 'confirmed', 'rescheduled'];

/** "9:5" / "09:05" → minutes since midnight, or null. */
export function timeToMinutes(time: string | null | undefined): number | null {
  const m = typeof time === 'string' ? time.match(/^(\d{1,2}):(\d{2})/) : null;
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** Zero-padded "HH:mm". */
export function normalizeTime(time: string | null | undefined): string | null {
  const mins = timeToMinutes(time);
  if (mins === null) return null;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

/**
 * Clinic-local day containing an appointment date. "yyyy-MM-dd" strings are read as a
 * clinic-local calendar day; anything else is treated as an instant.
 */
export function appointmentDayRange(date: Date | string, tz: string) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return dayRangeInTz(combineDateAndTimeInTz(date, '12:00', tz), tz);
  }
  return dayRangeInTz(date, tz);
}

/**
 * Find an existing active appointment for the same doctor whose time range overlaps
 * [time, time + duration) on the same clinic-local day.
 */
export async function findDoctorConflict(opts: {
  tenantId: string | Types.ObjectId;
  doctorId: string | Types.ObjectId;
  appointmentDate: Date | string;
  appointmentTime: string;
  duration?: number;
  tz: string;
  excludeId?: string | Types.ObjectId;
}) {
  const start = timeToMinutes(opts.appointmentTime);
  if (start === null) return null;
  const end = start + (opts.duration || 30);
  const { start: dayStart, end: dayEnd } = appointmentDayRange(opts.appointmentDate, opts.tz);

  const sameDay = await doctorsBookedTimes(String(opts.tenantId), [String(opts.doctorId)], dayStart, dayEnd, {
    excludeId: opts.excludeId ? String(opts.excludeId) : undefined,
  });
  return (
    sameDay.find((apt) => {
      const s = timeToMinutes(apt.appointmentTime);
      if (s === null) return false;
      const e = s + (apt.duration || 30);
      return start < e && s < end;
    }) || null
  );
}

/** Allocate the next APT-xxxxxx code for a tenant (the Postgres counter, for every caller). */
export async function nextAppointmentCode(tenantId: string | Types.ObjectId): Promise<string> {
  return nextCode(String(tenantId));
}

/** Allocate the next walk-in queue number for the clinic-local day. */
export async function nextWalkInNumber(tenantId: string | Types.ObjectId, tz: string, date: Date = new Date()): Promise<number> {
  const { start, end } = dayRangeInTz(date, tz);
  return nextWalkIn(String(tenantId), { key: formatInTz(date, 'yyyy-MM-dd', tz), start, end });
}

/** Open online requests one person may hold at a clinic: a pending request blocks its slot for everyone else. */
export const MAX_PENDING_ONLINE_REQUESTS = 3;

/** True for a taken doctor/time slot (as opposed to a code collision). */
export function isSlotDuplicateError(error: any): boolean {
  if (error instanceof SlotTakenError) return true;
  // Mongo, for the routes still writing appointments there.
  if (error?.code !== 11000) return false;
  const keys = Object.keys(error?.keyPattern || error?.keyValue || {});
  return keys.length === 0 || keys.includes('appointmentTime') || keys.includes('doctor');
}
