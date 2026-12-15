import 'server-only';

import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { nextSequence, formatCode } from '@/lib/db/counters';
import { patientInTenant } from '@/lib/db/scope';
import { claimFree } from '@/lib/db/claims';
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

/**
 * Bookings since `since` that name a room (free text), grouped by the trimmed lower-case name,
 * split into before today, today and after. For the rooms page. Cancelled ones don't count.
 */
export async function roomBookingCounts(
  tenantId: string,
  since: Date,
  today: { start: Date; end: Date },
  db: DbOrTx = getDb()
): Promise<{ key: string; label: string; past: number; today: number; ahead: number }[]> {
  const start = today.start.toISOString();
  const end = today.end.toISOString();
  const rows = await db
    .select({
      key: sql<string>`lower(btrim(${appointments.room}))`,
      label: sql<string>`(array_agg(btrim(${appointments.room}) order by ${appointments.createdAt}, ${appointments.id}))[1]`,
      past: sql<number>`count(*) filter (where ${appointments.appointmentDate} < ${start}::timestamptz)::int`,
      today: sql<number>`count(*) filter (where ${appointments.appointmentDate} >= ${start}::timestamptz and ${appointments.appointmentDate} <= ${end}::timestamptz)::int`,
      ahead: sql<number>`count(*) filter (where ${appointments.appointmentDate} > ${end}::timestamptz)::int`,
    })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        gte(appointments.appointmentDate, since),
        ne(appointments.status, 'cancelled'),
        sql`${appointments.room} is not null and ${appointments.room} <> ''`
      )
    )
    .groupBy(sql`lower(btrim(${appointments.room}))`);
  return rows.map((r) => ({ ...r, past: Number(r.past), today: Number(r.today), ahead: Number(r.ahead) }));
}

/**
 * Closes the patient's open appointment when their queue entry ends: the given one, else their
 * newest open one dated within `day` (never a future one). Returns its id and previous status,
 * for the status webhook, or null when none changed.
 */
export async function closeOpenAppointment(
  tenantId: string,
  q: { patientId: string; appointmentId?: string | null; day?: { start: Date; end: Date }; status: 'completed' | 'cancelled' | 'no-show' },
  db: DbOrTx = getDb()
): Promise<{ id: string; previous: AppointmentStatus } | null> {
  if (!q.appointmentId && !q.day) return null;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: appointments.id, status: appointments.status })
      .from(appointments)
      .where(
        and(
          eq(appointments.tenantId, tenantId),
          eq(appointments.patientId, lower(q.patientId)),
          inArray(appointments.status, ACTIVE_STATUSES),
          q.appointmentId
            ? eq(appointments.id, lower(q.appointmentId))
            : or(
                and(gte(appointments.appointmentDate, q.day!.start), lte(appointments.appointmentDate, q.day!.end)),
                and(gte(appointments.scheduledAt, q.day!.start), lte(appointments.scheduledAt, q.day!.end))
              )
        )
      )
      .orderBy(sql`${appointments.appointmentDate} desc nulls last`, sql`${appointments.appointmentTime} desc nulls last`)
      .limit(1)
      .for('update');
    if (!row) return null;
    await tx.update(appointments).set({ status: q.status }).where(eq(appointments.id, row.id));
    return { id: row.id, previous: row.status };
  });
}

/**
 * Open appointments of a clinic dated (or scheduled) within [start, end], for the end-of-day
 * cleanup and the no-show check. `statuses` defaults to all open ones.
 */
export async function openAppointmentsInRange(
  tenantId: string,
  range: { start: Date; end: Date; endExclusive?: boolean; requireTime?: boolean },
  statuses: AppointmentStatus[] = ACTIVE_STATUSES,
  limit = 2000,
  db: DbOrTx = getDb()
): Promise<Pick<AppointmentRow, 'id' | 'patientId' | 'appointmentDate' | 'appointmentTime' | 'scheduledAt' | 'duration'>[]> {
  const upTo = (col: typeof appointments.appointmentDate | typeof appointments.scheduledAt) => (range.endExclusive ? lt(col, range.end) : lte(col, range.end));
  return db
    .select({
      id: appointments.id,
      patientId: appointments.patientId,
      appointmentDate: appointments.appointmentDate,
      appointmentTime: appointments.appointmentTime,
      scheduledAt: appointments.scheduledAt,
      duration: appointments.duration,
    })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        inArray(appointments.status, statuses),
        or(
          and(gte(appointments.scheduledAt, range.start), upTo(appointments.scheduledAt)),
          and(
            gte(appointments.appointmentDate, range.start),
            upTo(appointments.appointmentDate),
            range.requireTime ? sql`coalesce(${appointments.appointmentTime}, '') <> ''` : undefined
          )
        )
      )
    )
    .orderBy(asc(appointments.id))
    .limit(limit);
}

/** Sets the status of an appointment only while it is in `from`; returns the previous status, or null. */
export async function setAppointmentStatusIf(
  tenantId: string,
  id: string,
  from: AppointmentStatus[],
  status: AppointmentStatus,
  db: DbOrTx = getDb()
): Promise<AppointmentStatus | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: appointments.id, status: appointments.status })
      .from(appointments)
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, lower(id)), inArray(appointments.status, from)))
      .for('update');
    if (!row) return null;
    if (row.status === status) return null;
    await tx.update(appointments).set({ status }).where(eq(appointments.id, row.id));
    return row.status;
  });
}

/** The doctor each of these appointments was booked with (null when none). */
export async function bookedDoctors(
  tenantId: string,
  appointmentIds: (string | null | undefined)[],
  db: DbOrTx = getDb()
): Promise<Map<string, string | null>> {
  const wanted = [...new Set(appointmentIds.filter((v): v is string => !!v))];
  if (!wanted.length) return new Map();
  const rows = await db
    .select({ id: appointments.id, doctorId: appointments.doctorId })
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), inArray(appointments.id, wanted)));
  return new Map(rows.map((r) => [r.id, r.doctorId]));
}

/** Time, doctor and status of the clinic's appointments dated from `since` on (scheduling hints). */
export async function appointmentsSince(
  tenantId: string,
  since: Date,
  db: DbOrTx = getDb()
): Promise<Pick<AppointmentRow, 'appointmentDate' | 'appointmentTime' | 'doctorId' | 'status'>[]> {
  return db
    .select({
      appointmentDate: appointments.appointmentDate,
      appointmentTime: appointments.appointmentTime,
      doctorId: appointments.doctorId,
      status: appointments.status,
    })
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), gte(appointments.appointmentDate, since)));
}

/**
 * The patient page's appointments block: the newest `recent` (latest date first), the total, and
 * the next active one from `from` on. Doctor is { _id, firstName, lastName } (null when not this
 * clinic's); only the fields the page shows.
 */
export async function patientAppointmentsSummary(
  tenantId: string,
  patientId: string,
  opts: { recent: number; from: Date },
  db: DbOrTx = getDb()
): Promise<{ items: AppointmentDoc[]; total: number; next: AppointmentDoc | null }> {
  const mine = and(eq(appointments.tenantId, tenantId), eq(appointments.patientId, lower(patientId)));
  const [recent, [{ total }], upcoming] = await Promise.all([
    db
      .select()
      .from(appointments)
      .where(mine)
      .orderBy(sql`${appointments.appointmentDate} desc nulls last`, sql`${appointments.appointmentTime} desc nulls last`, desc(appointments.id))
      .limit(opts.recent),
    db.select({ total: sql<number>`count(*)::int` }).from(appointments).where(mine),
    db
      .select()
      .from(appointments)
      .where(and(mine, inArray(appointments.status, ACTIVE_STATUSES), gte(appointments.appointmentDate, opts.from)))
      .orderBy(asc(appointments.appointmentDate), sql`${appointments.appointmentTime} asc nulls first`, asc(appointments.id))
      .limit(1),
  ]);
  const fields = ['_id', 'appointmentCode', 'appointmentDate', 'appointmentTime', 'status', 'reason', 'doctor', 'isWalkIn'];
  const pick = (doc: AppointmentDoc, keep: string[]) =>
    Object.fromEntries(Object.entries(doc).filter(([k]) => keep.includes(k))) as AppointmentDoc;
  const docs = await populateAppointments(tenantId, [...recent, ...upcoming], { doctorSpecialty: false, provider: false }, db);
  return {
    items: docs.slice(0, recent.length).map((d) => pick(d, fields)),
    total,
    next: upcoming.length ? pick(docs[recent.length], fields.filter((f) => f !== 'isWalkIn')) : null,
  };
}

// ── Reminders ────────────────────────────────────────────────────────────────────────────

/**
 * Active (pending, scheduled, confirmed) appointments of the clinic on [start, end], by date or
 * scheduledAt, not yet reminded; patient (firstName lastName phone) and doctor populated.
 */
export async function appointmentsDueReminder(
  tenantId: string,
  start: Date,
  end: Date,
  limit: number,
  db: DbOrTx = getDb()
): Promise<AppointmentDoc[]> {
  const rows = await db
    .select()
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        inArray(appointments.status, ['pending', 'scheduled', 'confirmed']),
        isNull(appointments.reminderSentAt),
        or(
          and(gte(appointments.appointmentDate, start), lte(appointments.appointmentDate, end)),
          and(gte(appointments.scheduledAt, start), lte(appointments.scheduledAt, end))
        )
      )
    )
    .orderBy(asc(appointments.id))
    .limit(limit);
  return populateAppointments(tenantId, rows, { patientFields: ['firstName', 'lastName', 'phone'], doctorSpecialty: false, provider: false }, db);
}

/** Claim the appointment's reminder before sending; false when it was sent or another run holds it. */
export async function claimAppointmentReminder(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(appointments)
    .set({ reminderClaimedAt: new Date() })
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        eq(appointments.id, lower(id)),
        isNull(appointments.reminderSentAt),
        claimFree(appointments.reminderClaimedAt)
      )
    )
    .returning({ id: appointments.id });
  return rows.length === 1;
}

/** The reminder went out (`sent`), or give the claim back so a later run tries again. */
export async function settleAppointmentReminder(tenantId: string, id: string, sent: boolean, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(appointments)
    .set(sent ? { reminderSentAt: new Date(), reminderClaimedAt: null } : { reminderClaimedAt: null })
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, lower(id))));
}

/** No-shows per patient at the clinic, last marked since `since` (the cancellation policy), with the latest. */
export async function noShowCountsByPatient(
  tenantId: string,
  since: Date,
  limit: number,
  db: DbOrTx = getDb()
): Promise<{ patientId: string; count: number; last: Date }[]> {
  const rows = await db
    .select({
      patientId: appointments.patientId,
      count: sql<number>`count(*)::int`,
      last: sql<Date>`max(${appointments.updatedAt})`.mapWith((v) => new Date(v)),
    })
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.status, 'no-show'), gte(appointments.updatedAt, since)))
    .groupBy(appointments.patientId)
    .orderBy(asc(appointments.patientId))
    .limit(limit);
  return rows;
}

// ── Insurance check ──────────────────────────────────────────────────────────────────────

/** Active appointments on [start, end] whose insurance hasn't been checked, by id. */
export async function appointmentsAwaitingInsuranceCheck(
  tenantId: string,
  start: Date,
  end: Date,
  limit: number,
  db: DbOrTx = getDb()
): Promise<string[]> {
  const rows = await db
    .select({ id: appointments.id })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        gte(appointments.appointmentDate, start),
        lte(appointments.appointmentDate, end),
        inArray(appointments.status, ['pending', 'scheduled', 'confirmed']),
        isNull(appointments.insuranceCheckedAt)
      )
    )
    .orderBy(asc(appointments.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

/**
 * Mark the appointment's insurance as checked, once: the patient's id when this call marked it,
 * null when it isn't the clinic's or was already checked (so overlapping runs check it once).
 */
export async function markInsuranceChecked(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<string | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .update(appointments)
    .set({ insuranceCheckedAt: new Date() })
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, lower(id)), isNull(appointments.insuranceCheckedAt)))
    .returning({ patientId: appointments.patientId });
  return row?.patientId ?? null;
}

// ── Recurring series ─────────────────────────────────────────────────────────────────────

/** Completed appointments updated since `since` whose notes mention recurring (the series to extend). */
export async function recentlyCompletedRecurring(tenantId: string, since: Date, limit: number, db: DbOrTx = getDb()): Promise<AppointmentRow[]> {
  return db
    .select()
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        eq(appointments.status, 'completed'),
        sql`${appointments.notes} ~* 'recurring|recur'`,
        gte(appointments.updatedAt, since)
      )
    )
    .orderBy(asc(appointments.id))
    .limit(limit);
}

/**
 * The next occurrence of a series, unless one exists: any appointment (whatever its status, so a
 * cancelled or missed one isn't recreated) made from `parentId`, or the patient's on that day
 * (`ymd`, or a date in [dayStart, dayEnd]). Serialized per parent, so overlapping runs make one.
 * Null when it already exists.
 */
export async function createRecurringOccurrence(
  tenantId: string,
  parentId: string,
  window: { ymd: string; dayStart: Date; dayEnd: Date },
  values: AppointmentValues & { patientId: string },
  db: DbOrTx = getDb()
): Promise<AppointmentRow | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'recurring:' + parentId}))`);
    const [existing] = await tx
      .select({ id: appointments.id })
      .from(appointments)
      .where(
        and(
          eq(appointments.tenantId, tenantId),
          or(
            eq(appointments.recurringParentId, parentId),
            and(eq(appointments.patientId, values.patientId), eq(appointments.recurringOccurrenceDate, window.ymd)),
            and(
              eq(appointments.patientId, values.patientId),
              gte(appointments.appointmentDate, window.dayStart),
              lte(appointments.appointmentDate, window.dayEnd)
            )
          )
        )
      )
      .limit(1);
    if (existing) return null;
    return createAppointment(
      tenantId,
      { ...values, appointmentCode: await nextAppointmentCode(tenantId, tx), recurringParentId: parentId, recurringOccurrenceDate: window.ymd },
      tx
    );
  });
}

// ── SMS replies ──────────────────────────────────────────────────────────────────────────

/**
 * Active (pending, scheduled, confirmed) appointments dated in [from, to] of patients whose phone
 * is one of `phones`, only where the patient belongs to the appointment's clinic; soonest first,
 * with patient { _id, firstName, lastName }. Any clinic: the inbound SMS number is shared.
 */
export async function upcomingAppointmentsByPhone(
  phones: string[],
  from: Date,
  to: Date,
  db: DbOrTx = getDb()
): Promise<(AppointmentRow & { patientFirstName: string; patientLastName: string })[]> {
  if (!phones.length) return [];
  const rows = await db
    .select({ a: appointments, firstName: patients.firstName, lastName: patients.lastName })
    .from(appointments)
    .innerJoin(patients, eq(patients.id, appointments.patientId))
    .innerJoin(patientTenants, and(eq(patientTenants.patientId, appointments.patientId), eq(patientTenants.tenantId, appointments.tenantId)))
    .where(
      and(
        inArray(patients.phone, phones),
        inArray(appointments.status, ['pending', 'scheduled', 'confirmed']),
        gte(appointments.appointmentDate, from),
        lte(appointments.appointmentDate, to)
      )
    )
    .orderBy(asc(appointments.appointmentDate), asc(appointments.id));
  return rows.map((r) => ({ ...r.a, patientFirstName: r.firstName, patientLastName: r.lastName }));
}

/** The doctor's appointments dated in [from, to] that aren't cancelled, patient { firstName lastName } populated (the calendar feed). */
export async function doctorCalendarAppointments(
  tenantId: string,
  doctorId: string,
  from: Date,
  to: Date,
  db: DbOrTx = getDb()
): Promise<AppointmentDoc[]> {
  const rows = await db
    .select()
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        eq(appointments.doctorId, lower(doctorId)),
        ne(appointments.status, 'cancelled'),
        gte(appointments.appointmentDate, from),
        lte(appointments.appointmentDate, to)
      )
    )
    .orderBy(asc(appointments.appointmentDate), asc(appointments.id));
  return populateAppointments(tenantId, rows, { patientFields: ['firstName', 'lastName'], doctorSpecialty: false, provider: false }, db);
}

/** How many appointments at this clinic name the doctor. */
export async function countDoctorAppointments(tenantId: string, doctorId: string, db: DbOrTx = getDb()): Promise<number> {
  if (!isHexId(lower(doctorId))) return 0;
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.doctorId, lower(doctorId))));
  return row?.n ?? 0;
}
