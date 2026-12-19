import 'server-only';

import { and, asc, count, eq, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { appointments, doctors, specializations, users, visits } from '@/lib/db/schema';

/**
 * Reads and the one write of smart doctor assignment (lib/automations/smart-assignment.ts), in a
 * few batched queries instead of several per doctor.
 */

const lower = (id: string) => id.toLowerCase();
const ACTIVE = ['pending', 'scheduled', 'confirmed'] as const;

export type AssignableDoctor = {
  _id: string;
  firstName: string;
  lastName: string;
  specializationName: string | null;
  /** The doctor's login (users.doctor_profile_id), the provider on their visits. */
  userId: string | null;
};

/** The clinic's active doctors (up to `limit`) with their specialty and login. */
export async function assignableDoctors(tenantId: string, limit: number, db: DbOrTx = getDb()): Promise<AssignableDoctor[]> {
  const rows = await db
    .select({
      id: doctors.id,
      firstName: doctors.firstName,
      lastName: doctors.lastName,
      specializationName: specializations.name,
    })
    .from(doctors)
    .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
    .where(and(eq(doctors.tenantId, tenantId), eq(doctors.status, 'active')))
    .orderBy(asc(doctors.id))
    .limit(limit);
  if (!rows.length) return [];
  const logins = await db
    .select({ id: users.id, doctorId: users.doctorProfileId })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), inArray(users.doctorProfileId, rows.map((r) => r.id))))
    .orderBy(asc(users.id));
  const loginOf = new Map<string, string>();
  for (const l of logins) if (l.doctorId && !loginOf.has(l.doctorId)) loginOf.set(l.doctorId, l.id);
  return rows.map((r) => ({
    _id: r.id,
    firstName: r.firstName,
    lastName: r.lastName,
    specializationName: r.specializationName ?? null,
    userId: loginOf.get(r.id) ?? null,
  }));
}

export type DayBooking = {
  doctorId: string | null;
  providerId: string | null;
  appointmentDate: Date | null;
  appointmentTime: string | null;
  scheduledAt: Date | null;
  duration: number | null;
};

/** Active appointments on [dayStart, dayEnd] (by date or scheduledAt) whose doctor or provider is one of `ids`. */
export async function dayBookingsOf(tenantId: string, ids: string[], dayStart: Date, dayEnd: Date, db: DbOrTx = getDb()): Promise<DayBooking[]> {
  if (!ids.length) return [];
  return db
    .select({
      doctorId: appointments.doctorId,
      providerId: appointments.providerId,
      appointmentDate: appointments.appointmentDate,
      appointmentTime: appointments.appointmentTime,
      scheduledAt: appointments.scheduledAt,
      duration: appointments.duration,
    })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        or(inArray(appointments.doctorId, ids), inArray(appointments.providerId, ids)),
        or(
          and(gte(appointments.appointmentDate, dayStart), lte(appointments.appointmentDate, dayEnd)),
          and(gte(appointments.scheduledAt, dayStart), lte(appointments.scheduledAt, dayEnd))
        ),
        inArray(appointments.status, [...ACTIVE])
      )
    );
}

/** Closed visits of the patient at the clinic per provider, for these providers. */
export async function closedVisitsWithProviders(tenantId: string, patientId: string, providerIds: string[], db: DbOrTx = getDb()): Promise<Map<string, number>> {
  if (!providerIds.length || !isHexId(lower(patientId))) return new Map();
  const rows = await db
    .select({ providerId: visits.providerId, n: count() })
    .from(visits)
    .where(
      and(
        eq(visits.tenantId, tenantId),
        eq(visits.patientId, lower(patientId)),
        inArray(visits.providerId, providerIds),
        eq(visits.status, 'closed')
      )
    )
    .groupBy(visits.providerId);
  return new Map(rows.map((r) => [r.providerId!, r.n]));
}

const unassigned = and(isNull(appointments.doctorId), isNull(appointments.providerId));

/** Upcoming active appointments with neither a doctor nor a provider, soonest first. */
export async function unassignedUpcoming(tenantId: string, from: Date, limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const rows = await db
    .select({ id: appointments.id })
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), unassigned, inArray(appointments.status, [...ACTIVE]), gte(appointments.appointmentDate, from)))
    // nulls first matches appointments_tenant_date_time_idx; the date filter already excludes nulls.
    .orderBy(sql`${appointments.appointmentDate} asc nulls first`, asc(appointments.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

/** Give the appointment its doctor (and their login as provider) only if it still has neither. */
export async function assignIfUnassigned(
  tenantId: string,
  appointmentId: string,
  doctorId: string,
  providerId: string | null,
  db: DbOrTx = getDb()
): Promise<boolean> {
  const rows = await db
    .update(appointments)
    .set({ doctorId, ...(providerId ? { providerId } : {}), updatedAt: new Date() })
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, lower(appointmentId)), unassigned))
    .returning({ id: appointments.id });
  return rows.length === 1;
}
