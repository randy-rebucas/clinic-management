import 'server-only';

import { and, asc, desc, eq, gte, inArray, lt, lte, ne, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { nextSequence, formatCode } from '@/lib/db/counters';
import { patientInTenant } from '@/lib/db/scope';
import {
  appointments,
  documents,
  doctors,
  patients,
  patientTenants,
  queues,
  referrals,
  specializations,
  users,
  visits,
  waitlistEntries,
} from '@/lib/db/schema';
import { newRoomName } from '@/lib/teleconsult';

/**
 * Appointments (Postgres). Replaces models/Appointment for the staff appointment routes, the
 * public booking page, the REST API, and the booking helpers (lib/appointment-booking.ts).
 *
 * API shape: what Mongoose `.lean()` gave. `_id`; the refs under their Mongo names (`patient`,
 * `doctor`, `provider`, `createdBy`, `waitlistFilledBy`); `teleconsult: { roomName }`. A null
 * column is left out. With `populate`, `patient` is { _id, firstName, lastName, email, phone }
 * (null when the patient isn't at this clinic), `doctor` { _id, firstName, lastName,
 * specializationId: { _id, name } } (null when not this clinic's), `provider` { _id, name, email }.
 *
 * Postgres has no save hooks: callers send the appointment.created and status_changed webhooks
 * (lib/webhook-model-hooks.ts) from what these return.
 */

export type AppointmentRow = typeof appointments.$inferSelect;
export type AppointmentStatus = AppointmentRow['status'];
export type AppointmentDoc = Record<string, unknown> & { _id: string; status: AppointmentStatus };

/** Statuses that occupy a doctor's time slot. */
export const ACTIVE_STATUSES: AppointmentStatus[] = ['pending', 'scheduled', 'confirmed', 'rescheduled'];

const SLOT_INDEX = 'appointments_active_doctor_slot_uq';

/** Another active appointment holds this doctor's date and time (the unique slot index). */
export class SlotTakenError extends Error {
  constructor() {
    super('The doctor already has an appointment at this time.');
    this.name = 'SlotTakenError';
  }
}

/** The appointment can't be saved as given (Mongoose's validation and pre-save checks). */
export class AppointmentInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppointmentInputError';
  }
}

const RENAMED: Partial<Record<keyof AppointmentRow, string>> = {
  id: '_id',
  patientId: 'patient',
  doctorId: 'doctor',
  providerId: 'provider',
  createdById: 'createdBy',
  waitlistFilledById: 'waitlistFilledBy',
};

/** The lean API shape of a row, without populating. */
export function appointmentDoc(row: AppointmentRow): AppointmentDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined || key === 'teleconsultRoomName') continue;
    doc[RENAMED[key as keyof AppointmentRow] ?? key] = value;
  }
  if (row.teleconsultRoomName) doc.teleconsult = { roomName: row.teleconsultRoomName };
  return doc as AppointmentDoc;
}

// ── Populating ───────────────────────────────────────────────────────────────────────────

type PopulateOptions = {
  /** Patient fields (default firstName lastName email phone). */
  patientFields?: ('firstName' | 'lastName' | 'email' | 'phone')[];
  /** Doctor with its specialty (default true). */
  doctorSpecialty?: boolean;
  /** Populate the provider (default true). */
  provider?: boolean;
};

/** Replaces the patient, doctor and provider ids with their records, as Mongoose's populate. */
export async function populateAppointments(
  tenantId: string,
  rows: AppointmentRow[],
  opts: PopulateOptions = {},
  db: DbOrTx = getDb()
): Promise<AppointmentDoc[]> {
  const docs = rows.map(appointmentDoc);
  if (!rows.length) return docs;
  const patientIds = [...new Set(rows.map((r) => r.patientId))];
  const doctorIds = [...new Set(rows.map((r) => r.doctorId).filter((v): v is string => !!v))];
  const providerIds = opts.provider === false ? [] : [...new Set(rows.map((r) => r.providerId).filter((v): v is string => !!v))];
  const fields = opts.patientFields ?? ['firstName', 'lastName', 'email', 'phone'];

  const [pts, docsRows, provs] = await Promise.all([
    db
      .select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName, email: patients.email, phone: patients.phone })
      .from(patients)
      .where(patientInTenant(tenantId, inArray(patients.id, patientIds))),
    doctorIds.length
      ? db
          .select({
            id: doctors.id,
            firstName: doctors.firstName,
            lastName: doctors.lastName,
            specId: specializations.id,
            specName: specializations.name,
            hasSpec: doctors.specializationId,
          })
          .from(doctors)
          .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
          .where(and(eq(doctors.tenantId, tenantId), inArray(doctors.id, doctorIds)))
      : Promise.resolve([]),
    providerIds.length
      ? db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, providerIds))
      : Promise.resolve([]),
  ]);

  const patientMap = new Map(
    pts.map((p) => {
      const out: Record<string, unknown> = { _id: p.id };
      for (const f of fields) if (p[f] != null) out[f] = p[f];
      return [p.id, out];
    })
  );
  const doctorMap = new Map(
    docsRows.map((d) => {
      const out: Record<string, unknown> = { _id: d.id, firstName: d.firstName, lastName: d.lastName };
      if (opts.doctorSpecialty !== false && d.hasSpec) out.specializationId = d.specId ? { _id: d.specId, name: d.specName } : null;
      return [d.id, out];
    })
  );
  const providerMap = new Map(provs.map((u) => [u.id, { _id: u.id, name: u.name, email: u.email }]));

  return docs.map((doc, i) => {
    const r = rows[i];
    doc.patient = patientMap.get(r.patientId) ?? null;
    if (r.doctorId) doc.doctor = doctorMap.get(r.doctorId) ?? null;
    if (r.providerId && opts.provider !== false) doc.provider = providerMap.get(r.providerId) ?? null;
    return doc;
  });
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────

const lower = (id: string) => id.toLowerCase();

/** The stored row of one of this clinic's appointments. */
export async function getAppointmentRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<AppointmentRow | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .select()
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, lower(id))));
  return row ?? null;
}

/** An appointment by id, whatever its clinic (signed patient links; the caller checked the token). */
export async function getAppointmentAnyClinic(id: string, db: DbOrTx = getDb()): Promise<AppointmentRow | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db.select().from(appointments).where(eq(appointments.id, lower(id)));
  return row ?? null;
}

/** One of this clinic's appointments with patient, doctor and provider populated. */
export async function getAppointment(
  tenantId: string,
  id: string,
  opts: PopulateOptions = {},
  db: DbOrTx = getDb()
): Promise<AppointmentDoc | null> {
  const row = await getAppointmentRow(tenantId, id, db);
  if (!row) return null;
  const [doc] = await populateAppointments(tenantId, [row], opts, db);
  return doc;
}

export type AppointmentListQuery = {
  dateFrom?: Date;
  dateTo?: Date;
  doctorId?: string;
  patientId?: string;
  statuses?: AppointmentStatus[];
  isWalkIn?: boolean;
  room?: string;
  limit: number;
  offset: number;
};

function listWhere(tenantId: string, q: Omit<AppointmentListQuery, 'limit' | 'offset'>): SQL {
  return and(
    eq(appointments.tenantId, tenantId),
    q.dateFrom ? gte(appointments.appointmentDate, q.dateFrom) : undefined,
    q.dateTo ? lte(appointments.appointmentDate, q.dateTo) : undefined,
    q.doctorId ? eq(appointments.doctorId, lower(q.doctorId)) : undefined,
    q.patientId ? eq(appointments.patientId, lower(q.patientId)) : undefined,
    q.statuses ? (q.statuses.length ? inArray(appointments.status, q.statuses) : sql`false`) : undefined,
    q.isWalkIn !== undefined ? eq(appointments.isWalkIn, q.isWalkIn) : undefined,
    q.room !== undefined ? eq(appointments.room, q.room) : undefined
  )!;
}

/** A page of this clinic's appointments by date then time (undated first, as Mongo sorted), and the total. */
export async function listAppointments(
  tenantId: string,
  q: AppointmentListQuery,
  db: DbOrTx = getDb()
): Promise<{ rows: AppointmentDoc[]; total: number }> {
  const where = listWhere(tenantId, q);
  const [rows, [{ total }]] = await Promise.all([
    db
      .select()
      .from(appointments)
      .where(where)
      .orderBy(sql`${appointments.appointmentDate} asc nulls first`, sql`${appointments.appointmentTime} asc nulls first`, asc(appointments.id))
      .limit(q.limit)
      .offset(q.offset),
    db.select({ total: sql<number>`count(*)::int` }).from(appointments).where(where),
  ]);
  return { rows: await populateAppointments(tenantId, rows, {}, db), total };
}

/** Active appointments of these doctors on [dayStart, dayEnd] (conflicts and free slots). */
export async function doctorsBookedTimes(
  tenantId: string,
  doctorIds: string[],
  dayStart: Date,
  dayEnd: Date,
  opts: { excludeId?: string } = {},
  db: DbOrTx = getDb()
): Promise<{ id: string; doctorId: string; appointmentTime: string | null; duration: number | null; appointmentCode: string | null }[]> {
  const ids = [...new Set(doctorIds.map(lower))].filter(isHexId);
  if (!ids.length) return [];
  const rows = await db
    .select({
      id: appointments.id,
      doctorId: appointments.doctorId,
      appointmentTime: appointments.appointmentTime,
      duration: appointments.duration,
      appointmentCode: appointments.appointmentCode,
    })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        inArray(appointments.doctorId, ids),
        gte(appointments.appointmentDate, dayStart),
        lte(appointments.appointmentDate, dayEnd),
        inArray(appointments.status, ACTIVE_STATUSES),
        opts.excludeId && isHexId(lower(opts.excludeId)) ? ne(appointments.id, lower(opts.excludeId)) : undefined
      )
    )
    .orderBy(asc(appointments.id));
  return rows.map((r) => ({ ...r, doctorId: r.doctorId! }));
}

/** Per clinic-local day of [start, end]: booked (not cancelled), walk-ins and cancelled. */
export async function appointmentDayCounts(
  tenantId: string,
  opts: { start: Date; end: Date; tz: string; doctorId?: string },
  db: DbOrTx = getDb()
): Promise<{ date: string; booked: number; walkIns: number; cancelled: number }[]> {
  return db
    .select({
      date: sql<string>`to_char(${appointments.appointmentDate} at time zone ${opts.tz}, 'YYYY-MM-DD')`,
      booked: sql<number>`(count(*) filter (where ${appointments.status} <> 'cancelled'))::int`,
      walkIns: sql<number>`(count(*) filter (where ${appointments.status} <> 'cancelled' and ${appointments.isWalkIn}))::int`,
      cancelled: sql<number>`(count(*) filter (where ${appointments.status} = 'cancelled'))::int`,
    })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        gte(appointments.appointmentDate, opts.start),
        lte(appointments.appointmentDate, opts.end),
        opts.doctorId ? eq(appointments.doctorId, lower(opts.doctorId)) : undefined
      )
    )
    .groupBy(sql`1`)
    .orderBy(sql`1`);
}

/** Appointments this clinic created since `since` (and up to `until`), for the plan limits. */
export async function countAppointmentsCreated(tenantId: string, since: Date, until?: Date, db: DbOrTx = getDb()): Promise<number> {
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(appointments)
    .where(
      and(eq(appointments.tenantId, tenantId), gte(appointments.createdAt, since), until ? lte(appointments.createdAt, until) : undefined)
    );
  return n;
}

/**
 * Pending online requests whose note carries this submitted phone (one line
 * "Submitted phone: +63…"), for the public booking's per-number cap.
 */
export async function countPendingOnlineRequests(tenantId: string, phoneE164: string, db: DbOrTx = getDb()): Promise<number> {
  const digits = phoneE164.replace(/\D/g, '');
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        eq(appointments.status, 'pending'),
        eq(appointments.isWalkIn, false),
        // (?n): ^ and $ match at line breaks, as Mongo's m flag.
        sql`${appointments.notes} ~ ${`(?n)^Submitted phone: \\+${digits}$`}`
      )
    );
  return n;
}

// ── Codes and numbers ────────────────────────────────────────────────────────────────────

/** Next APT-xxxxxx code of a clinic (per-clinic sequence, seeded from the highest code). */
export async function nextAppointmentCode(tenantId: string, db: DbOrTx = getDb()): Promise<string> {
  const tid = lower(String(tenantId));
  const seq = await nextSequence(
    tid,
    'appointment',
    async () => {
      const [row] = await db
        .select({ max: sql<number | null>`max(substring(${appointments.appointmentCode} from 5)::int)` })
        .from(appointments)
        .where(and(eq(appointments.tenantId, tid), sql`${appointments.appointmentCode} ~ '^APT-[0-9]+$'`));
      return Number(row?.max ?? 0);
    },
    db
  );
  return formatCode('APT', seq);
}

/** Next walk-in queue number for the clinic-local day `dayKey` ([start, end] in UTC). */
export async function nextWalkInNumber(
  tenantId: string,
  day: { key: string; start: Date; end: Date },
  db: DbOrTx = getDb()
): Promise<number> {
  const tid = lower(String(tenantId));
  return nextSequence(
    tid,
    `walkin:${day.key}`,
    async () => {
      const [row] = await db
        .select({ max: sql<number | null>`max(${appointments.queueNumber})` })
        .from(appointments)
        .where(
          and(
            eq(appointments.tenantId, tid),
            eq(appointments.isWalkIn, true),
            gte(appointments.appointmentDate, day.start),
            lte(appointments.appointmentDate, day.end)
          )
        );
      return Number(row?.max ?? 0);
    },
    db
  );
}

// ── Writing ──────────────────────────────────────────────────────────────────────────────

export type AppointmentValues = Partial<Omit<typeof appointments.$inferInsert, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>>;

function slotError(error: unknown): never {
  const e = pgError(error);
  if (e?.code === UNIQUE_VIOLATION && e.constraint === SLOT_INDEX) throw new SlotTakenError();
  throw error;
}

/**
 * A new appointment of this clinic. Mongoose's rules: a date and time or a scheduledAt, a doctor
 * or a provider, duration 15–240; a video visit gets its room. Throws AppointmentInputError or
 * SlotTakenError. Returns the stored row.
 */
export async function createAppointment(
  tenantId: string,
  values: AppointmentValues & { patientId: string },
  db: DbOrTx = getDb()
): Promise<AppointmentRow> {
  if (!((values.appointmentDate && values.appointmentTime) || values.scheduledAt)) {
    throw new AppointmentInputError('Either (appointmentDate + appointmentTime) or scheduledAt must be provided');
  }
  if (!values.doctorId && !values.providerId) throw new AppointmentInputError('Either doctor or provider must be provided');
  if (values.duration != null && (values.duration < 15 || values.duration > 240)) {
    throw new AppointmentInputError('Duration must be 15 to 240 minutes');
  }
  const insert = { ...values, id: newId(), tenantId };
  if (insert.modality === 'teleconsult' && !insert.teleconsultRoomName) insert.teleconsultRoomName = newRoomName();
  try {
    const [row] = await db.insert(appointments).values(insert).returning();
    return row;
  } catch (error) {
    slotError(error);
  }
}

/**
 * Changes one of this clinic's appointments. Switching to video gives it a room when it has
 * none. Returns the row before and after, or null when it isn't this clinic's. Throws
 * SlotTakenError.
 */
export async function updateAppointment(
  tenantId: string,
  id: string,
  set: AppointmentValues,
  db: DbOrTx = getDb()
): Promise<{ before: AppointmentRow; after: AppointmentRow } | null> {
  if (set.duration != null && (set.duration < 15 || set.duration > 240)) {
    throw new AppointmentInputError('Duration must be 15 to 240 minutes');
  }
  return db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(appointments)
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, lower(id))))
      .for('update');
    if (!before) return null;
    const values = { ...set };
    if (values.modality === 'teleconsult' && !before.teleconsultRoomName && !values.teleconsultRoomName) {
      values.teleconsultRoomName = newRoomName();
    }
    if (!Object.keys(values).length) return { before, after: before };
    try {
      const [after] = await tx.transaction((sp) =>
        sp.update(appointments).set(values).where(eq(appointments.id, before.id)).returning()
      );
      return { before, after };
    } catch (error) {
      slotError(error);
    }
  });
}

/** Gives a video visit its room if it has none; returns the room name. */
export async function ensureTeleconsultRoom(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<string | null> {
  const [set] = await db
    .update(appointments)
    .set({ teleconsultRoomName: newRoomName() })
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, lower(id)), sql`${appointments.teleconsultRoomName} is null`))
    .returning({ room: appointments.teleconsultRoomName });
  if (set) return set.room;
  const [row] = await db
    .select({ room: appointments.teleconsultRoomName })
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, lower(id))));
  return row?.room ?? null;
}

/**
 * Sets the status of an appointment still open (pending, scheduled, confirmed, rescheduled),
 * for the patient's confirm/cancel links. Returns the previous status, 'closed' with the
 * current one when it can no longer change, or null when there is no such appointment.
 */
export async function setOpenAppointmentStatus(
  id: string,
  status: AppointmentStatus,
  tenantId?: string,
  db: DbOrTx = getDb()
): Promise<{ outcome: 'changed' | 'unchanged'; previous: AppointmentStatus } | { outcome: 'closed'; current: AppointmentStatus } | null> {
  if (!isHexId(lower(id))) return null;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: appointments.id, status: appointments.status })
      .from(appointments)
      .where(and(eq(appointments.id, lower(id)), tenantId ? eq(appointments.tenantId, tenantId) : undefined))
      .for('update');
    if (!row) return null;
    if (!ACTIVE_STATUSES.includes(row.status)) return { outcome: 'closed', current: row.status } as const;
    if (row.status === status) return { outcome: 'unchanged', previous: row.status } as const;
    await tx.update(appointments).set({ status }).where(eq(appointments.id, row.id));
    return { outcome: 'changed', previous: row.status } as const;
  });
}

/**
 * Deletes one of this clinic's appointments. Records that pointed at it (queue entries, visits'
 * follow-ups, referrals, documents, the waitlist, recurring and waitlist links) keep pointing at
 * nothing, as with Mongo: the link is cleared. Returns false when it isn't this clinic's.
 */
export async function deleteAppointment(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(lower(id))) return false;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: appointments.id })
      .from(appointments)
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, lower(id))))
      .for('update');
    if (!row) return false;
    const aid = row.id;
    await Promise.all([
      tx.update(queues).set({ appointmentId: null }).where(eq(queues.appointmentId, aid)),
      tx.update(visits).set({ followUpAppointmentId: null }).where(eq(visits.followUpAppointmentId, aid)),
      tx.update(referrals).set({ appointmentId: null }).where(eq(referrals.appointmentId, aid)),
      tx.update(documents).set({ appointmentId: null }).where(eq(documents.appointmentId, aid)),
      tx.update(waitlistEntries).set({ filledAppointmentId: null }).where(eq(waitlistEntries.filledAppointmentId, aid)),
      tx.update(appointments).set({ recurringParentId: null }).where(eq(appointments.recurringParentId, aid)),
      tx.update(appointments).set({ waitlistFilledById: null }).where(eq(appointments.waitlistFilledById, aid)),
    ]);
    await tx.delete(appointments).where(eq(appointments.id, aid));
    return true;
  });
}

// ── Public REST API (v1) and webhooks ────────────────────────────────────────────────────

/**
 * A page of the clinic's appointments for GET /api/v1/appointments: newest id first, ids below
 * `before`. Fetch limit + 1 to learn whether there is more.
 */
export async function apiListAppointments(
  tenantId: string,
  q: {
    before?: string | null;
    dateFrom?: Date;
    dateTo?: Date;
    status?: AppointmentStatus;
    patientId?: string;
    doctorId?: string;
    take: number;
  },
  db: DbOrTx = getDb()
): Promise<AppointmentDoc[]> {
  const rows = await db
    .select()
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        q.before ? lt(appointments.id, lower(q.before)) : undefined,
        q.dateFrom ? gte(appointments.appointmentDate, q.dateFrom) : undefined,
        q.dateTo ? lte(appointments.appointmentDate, q.dateTo) : undefined,
        q.status ? eq(appointments.status, q.status) : undefined,
        q.patientId ? eq(appointments.patientId, lower(q.patientId)) : undefined,
        q.doctorId ? eq(appointments.doctorId, lower(q.doctorId)) : undefined
      )
    )
    .orderBy(desc(appointments.id))
    .limit(q.take);
  return rows.map(appointmentDoc);
}

/** Appointments by id, any clinic, in the lean shape (webhook events). */
export async function appointmentsByIds(ids: string[], db: DbOrTx = getDb()): Promise<AppointmentDoc[]> {
  const wanted = [...new Set(ids.map(lower))].filter(isHexId);
  if (!wanted.length) return [];
  const rows = await db.select().from(appointments).where(inArray(appointments.id, wanted));
  return rows.map(appointmentDoc);
}

/** Whether `patientId` is a patient of this clinic (cheap check before booking). */
export async function patientAtClinic(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(lower(patientId))) return false;
  const [row] = await db
    .select({ id: patientTenants.patientId })
    .from(patientTenants)
    .where(and(eq(patientTenants.tenantId, tenantId), eq(patientTenants.patientId, lower(patientId))))
    .limit(1);
  return !!row;
}
