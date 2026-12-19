import 'server-only';

import { and, count, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { appointments, prescriptions, visits } from '@/lib/db/schema';

/**
 * Per-doctor activity counts (app/api/doctors/_lib/doctor-stats.ts). Visits and prescriptions
 * name the doctor's login or the doctor, so callers pass every id that stands for one.
 */

export type DateWindow = { start?: Date | null; end?: Date | null };

const clean = (ids: string[]) => [...new Set(ids.map((id) => id.toLowerCase()).filter(isHexId))];

function inWindow(column: typeof appointments.appointmentDate | typeof visits.date | typeof prescriptions.issuedAt, w: DateWindow): (SQL | undefined)[] {
  return [w.start ? gte(column, w.start) : undefined, w.end ? lte(column, w.end) : undefined];
}

export async function doctorActivity(
  tenantId: string,
  doctorIds: string[],
  actorIds: string[],
  window: DateWindow,
  db: DbOrTx = getDb()
): Promise<{
  appointments: { owner: string | null; status: string; count: number }[];
  visits: { owner: string | null; status: string; type: string | null; count: number }[];
  prescriptions: { owner: string | null; status: string; count: number }[];
}> {
  const docs = clean(doctorIds);
  const actors = clean(actorIds);
  const [a, v, p] = await Promise.all([
    docs.length
      ? db
          .select({ owner: appointments.doctorId, status: appointments.status, count: count() })
          .from(appointments)
          .where(and(eq(appointments.tenantId, tenantId), inArray(appointments.doctorId, docs), ...inWindow(appointments.appointmentDate, window)))
          .groupBy(appointments.doctorId, appointments.status)
      : Promise.resolve([]),
    actors.length
      ? db
          .select({ owner: visits.providerId, status: visits.status, type: visits.visitType, count: count() })
          .from(visits)
          .where(and(eq(visits.tenantId, tenantId), inArray(visits.providerId, actors), ...inWindow(visits.date, window)))
          .groupBy(visits.providerId, visits.status, visits.visitType)
      : Promise.resolve([]),
    actors.length
      ? db
          .select({ owner: prescriptions.prescribedById, status: prescriptions.status, count: count() })
          .from(prescriptions)
          .where(and(eq(prescriptions.tenantId, tenantId), inArray(prescriptions.prescribedById, actors), ...inWindow(prescriptions.issuedAt, window)))
          .groupBy(prescriptions.prescribedById, prescriptions.status)
      : Promise.resolve([]),
  ]);
  return { appointments: a, visits: v, prescriptions: p };
}

export type DoctorDayRow = { doctorId: string; day: string; booked: number; seen: number; noShow: number; cancelled: number };

/**
 * Appointments per doctor and clinic-local day between two instants: `booked` leaves out
 * cancellations, `seen` is completed. One doctor, or every doctor of the clinic when doctorId is
 * left out (rows without a doctor are skipped).
 */
export async function appointmentsPerDoctorDay(
  tenantId: string,
  opts: { from: Date; to: Date; tz: string; doctorId?: string },
  db: DbOrTx = getDb()
): Promise<DoctorDayRow[]> {
  if (opts.doctorId !== undefined && !isHexId(opts.doctorId)) return [];
  const doctor = opts.doctorId ? sql`and a.doctor_id = ${opts.doctorId.toLowerCase()}` : sql`and a.doctor_id is not null`;
  const result = await db.execute(sql`
    select a.doctor_id as "doctorId",
           to_char(a.appointment_date at time zone ${opts.tz}, 'YYYY-MM-DD') as day,
           count(*) filter (where a.status <> 'cancelled') as booked,
           count(*) filter (where a.status = 'completed') as seen,
           count(*) filter (where a.status = 'no-show') as "noShow",
           count(*) filter (where a.status = 'cancelled') as cancelled
    from appointments a
    where a.tenant_id = ${tenantId}
      and a.appointment_date >= ${opts.from.toISOString()}::timestamptz
      and a.appointment_date <= ${opts.to.toISOString()}::timestamptz
      ${doctor}
    group by 1, 2`);
  return ([...result] as Record<string, unknown>[]).map((r) => ({
    doctorId: String(r.doctorId),
    day: String(r.day),
    booked: Number(r.booked) || 0,
    seen: Number(r.seen) || 0,
    noShow: Number(r.noShow) || 0,
    cancelled: Number(r.cancelled) || 0,
  }));
}

/** Appointment counts per status for one doctor, optionally within a window. */
export async function doctorAppointmentStatusCounts(
  tenantId: string,
  doctorId: string,
  window: DateWindow,
  db: DbOrTx = getDb()
): Promise<Record<string, number>> {
  if (!isHexId(doctorId)) return {};
  const rows = await db
    .select({ status: appointments.status, count: count() })
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.doctorId, doctorId.toLowerCase()), ...inWindow(appointments.appointmentDate, window)))
    .groupBy(appointments.status);
  return Object.fromEntries(rows.map((r) => [r.status, r.count]));
}
