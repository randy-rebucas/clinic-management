import 'server-only';

import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { nextSequence } from '@/lib/db/counters';
import { patientInTenant } from '@/lib/db/scope';
import { appointments, doctors, patients, queues, rooms } from '@/lib/db/schema';
import { formatInTz } from '@/lib/tz';

/**
 * The clinic queue (Postgres). Replaces models/Queue for the queue routes, the queue board, the
 * rooms page and the queue automations.
 *
 * API shape: what Mongoose `.lean()` gave. `_id`; the refs under their Mongo names (`patient`,
 * `appointment`, `visit`, `doctor`, `room`); a null column is left out. Populated, `patient` is
 * { _id, firstName, lastName, patientCode } (null when the patient isn't at this clinic), `doctor`
 * { _id, firstName, lastName } and `room` { _id, name, roomNumber } (null when not this
 * clinic's), `appointment` { _id, appointmentCode, appointmentDate, appointmentTime }.
 *
 * What the Mongoose hooks did is done here: the queue number on create (nextQueueNumber), and
 * consultationDuration when an entry is saved as completed (updateQueueEntry).
 */

export type QueueRow = typeof queues.$inferSelect;
export type QueueStatus = QueueRow['status'];
export type QueueType = QueueRow['queueType'];
export type QueueDoc = Record<string, unknown> & { _id: string; status: QueueStatus; queueNumber?: string };

/** Entries still in the clinic: in line, in consult, or out of the line for a while. */
export const LIVE_STATUSES: QueueStatus[] = ['waiting', 'in-progress', 'away'];

const IN_CONSULT_INDEX = 'queues_tenant_doctor_in_consult_uq';

/** Another entry is already in consult with this doctor (the one-consult-per-doctor index). */
export class ConsultTakenError extends Error {
  constructor() {
    super('This doctor just started a consult with another patient.');
    this.name = 'ConsultTakenError';
  }
}

/** The entry's status changed since it was read (another desk updated it). */
export class QueueChangedError extends Error {
  constructor() {
    super('Another desk just updated this patient. Check the queue and try again.');
    this.name = 'QueueChangedError';
  }
}

function consultTaken(error: unknown): boolean {
  const e = pgError(error);
  return e?.code === UNIQUE_VIOLATION && e.constraint === IN_CONSULT_INDEX;
}

const RENAMED: Partial<Record<keyof QueueRow, string>> = {
  id: '_id',
  patientId: 'patient',
  appointmentId: 'appointment',
  visitId: 'visit',
  doctorId: 'doctor',
  roomId: 'room',
};

/** The lean API shape of a row, without populating. */
export function queueDoc(row: Partial<QueueRow>): QueueDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    doc[RENAMED[key as keyof QueueRow] ?? key] = value;
  }
  return doc as QueueDoc;
}

const lower = (id: string) => id.toLowerCase();
const ids = (values: (string | null | undefined)[]) => [...new Set(values.filter((v): v is string => !!v))];

/** Call order: higher priority first, then whoever joined first. */
export const QUEUE_ORDER = [desc(queues.priority), asc(queues.queuedAt), asc(queues.id)];

// ── Populating ───────────────────────────────────────────────────────────────────────────

type PopulateOptions = { appointment?: boolean; room?: boolean };

/** Replaces the patient, doctor, room (and appointment) ids with their records, as Mongoose's populate. */
export async function populateQueue(
  tenantId: string,
  rows: QueueRow[],
  opts: PopulateOptions = {},
  db: DbOrTx = getDb()
): Promise<QueueDoc[]> {
  const docs = rows.map(queueDoc);
  if (!rows.length) return docs;
  const patientIds = ids(rows.map((r) => r.patientId));
  const doctorIds = ids(rows.map((r) => r.doctorId));
  const roomIds = opts.room === false ? [] : ids(rows.map((r) => r.roomId));
  const appointmentIds = opts.appointment ? ids(rows.map((r) => r.appointmentId)) : [];

  const [pts, docRows, roomRows, apts] = await Promise.all([
    db
      .select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName, patientCode: patients.patientCode })
      .from(patients)
      .where(patientInTenant(tenantId, inArray(patients.id, patientIds))),
    doctorIds.length
      ? db
          .select({ id: doctors.id, firstName: doctors.firstName, lastName: doctors.lastName })
          .from(doctors)
          .where(and(eq(doctors.tenantId, tenantId), inArray(doctors.id, doctorIds)))
      : Promise.resolve([]),
    roomIds.length
      ? db
          .select({ id: rooms.id, name: rooms.name, roomNumber: rooms.roomNumber })
          .from(rooms)
          .where(and(eq(rooms.tenantId, tenantId), inArray(rooms.id, roomIds)))
      : Promise.resolve([]),
    appointmentIds.length
      ? db
          .select({
            id: appointments.id,
            appointmentCode: appointments.appointmentCode,
            appointmentDate: appointments.appointmentDate,
            appointmentTime: appointments.appointmentTime,
          })
          .from(appointments)
          .where(and(eq(appointments.tenantId, tenantId), inArray(appointments.id, appointmentIds)))
      : Promise.resolve([]),
  ]);

  const compact = (r: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) if (v !== null && v !== undefined) out[k === 'id' ? '_id' : k] = v;
    return out;
  };
  const patientMap = new Map(pts.map((p) => [p.id, compact(p)]));
  const doctorMap = new Map(docRows.map((d) => [d.id, compact(d)]));
  const roomMap = new Map(roomRows.map((r) => [r.id, compact(r)]));
  const appointmentMap = new Map(apts.map((a) => [a.id, compact(a)]));

  return docs.map((doc, i) => {
    const r = rows[i];
    doc.patient = patientMap.get(r.patientId) ?? null;
    if (r.doctorId) doc.doctor = doctorMap.get(r.doctorId) ?? null;
    if (r.roomId && opts.room !== false) doc.room = roomMap.get(r.roomId) ?? null;
    if (r.appointmentId && opts.appointment) doc.appointment = appointmentMap.get(r.appointmentId) ?? null;
    return doc;
  });
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────

/** The stored row of one of this clinic's entries. */
export async function getQueueRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<QueueRow | null> {
  if (!isHexId(lower(String(id)))) return null;
  const [row] = await db
    .select()
    .from(queues)
    .where(and(eq(queues.tenantId, tenantId), eq(queues.id, lower(String(id)))));
  return row ?? null;
}

/** One of this clinic's entries, populated. */
export async function getQueueEntry(
  tenantId: string,
  id: string,
  opts: PopulateOptions = {},
  db: DbOrTx = getDb()
): Promise<QueueDoc | null> {
  const row = await getQueueRow(tenantId, id, db);
  if (!row) return null;
  const [doc] = await populateQueue(tenantId, [row], opts, db);
  return doc;
}

export type QueueListQuery = {
  /** Only these statuses. */
  statuses?: QueueStatus[];
  /** Instead of statuses: everyone still live, plus anyone who joined since this time. */
  liveOrSince?: Date;
  doctorId?: string;
  roomId?: string;
  checkedIn?: boolean;
  awayReasonNot?: 'lab' | 'missed';
  /** 'call' (default): call order. 'joined': first to join first. */
  order?: 'call' | 'joined';
  limit: number;
};

/** The clinic's entries in call order. */
export async function listQueue(tenantId: string, q: QueueListQuery, db: DbOrTx = getDb()): Promise<QueueRow[]> {
  const where: (SQL | undefined)[] = [eq(queues.tenantId, tenantId)];
  if (q.liveOrSince) where.push(or(inArray(queues.status, LIVE_STATUSES), gte(queues.queuedAt, q.liveOrSince)));
  else if (q.statuses) where.push(q.statuses.length ? inArray(queues.status, q.statuses) : sql`false`);
  if (q.doctorId) where.push(eq(queues.doctorId, lower(q.doctorId)));
  if (q.roomId) where.push(eq(queues.roomId, lower(q.roomId)));
  if (q.checkedIn !== undefined) where.push(eq(queues.checkedIn, q.checkedIn));
  // Mongo's $ne also matched a missing field.
  if (q.awayReasonNot) where.push(or(isNull(queues.awayReason), ne(queues.awayReason, q.awayReasonNot)));
  return db
    .select()
    .from(queues)
    .where(and(...where))
    .orderBy(...(q.order === 'joined' ? [asc(queues.queuedAt), asc(queues.id)] : QUEUE_ORDER))
    .limit(q.limit);
}

/** The patient's live entry at this clinic, if any. */
export async function liveEntryOfPatient(
  tenantId: string,
  patientId: string,
  db: DbOrTx = getDb()
): Promise<Pick<QueueRow, 'id' | 'queueNumber' | 'checkedIn'> | null> {
  const [row] = await db
    .select({ id: queues.id, queueNumber: queues.queueNumber, checkedIn: queues.checkedIn })
    .from(queues)
    .where(and(eq(queues.tenantId, tenantId), eq(queues.patientId, lower(patientId)), inArray(queues.status, LIVE_STATUSES)))
    .limit(1);
  return row ?? null;
}

/** The patient's newest entry at this clinic in one of `statuses`. */
export async function newestEntryOfPatient(
  tenantId: string,
  patientId: string,
  statuses: QueueStatus[],
  db: DbOrTx = getDb()
): Promise<QueueRow | null> {
  const [row] = await db
    .select()
    .from(queues)
    .where(and(eq(queues.tenantId, tenantId), eq(queues.patientId, lower(patientId)), inArray(queues.status, statuses)))
    .orderBy(desc(queues.queuedAt), desc(queues.id))
    .limit(1);
  return row ?? null;
}

/**
 * The patient's entry for a visit being written: in consult or away, linked to the visit, or not
 * linked yet and queued within [from, to] (around when the visit began).
 */
export async function entryForVisit(
  tenantId: string,
  q: { patientId: string; visitId: string; from: Date; to: Date },
  db: DbOrTx = getDb()
): Promise<{ _id: string; queueNumber?: string; status: QueueStatus; awayReason?: 'lab' | 'missed' } | null> {
  const [row] = await db
    .select({ id: queues.id, queueNumber: queues.queueNumber, status: queues.status, awayReason: queues.awayReason })
    .from(queues)
    .where(
      and(
        eq(queues.tenantId, tenantId),
        eq(queues.patientId, lower(q.patientId)),
        inArray(queues.status, ['in-progress', 'away']),
        or(
          eq(queues.visitId, lower(q.visitId)),
          and(isNull(queues.visitId), gte(queues.queuedAt, q.from), lte(queues.queuedAt, q.to))
        )
      )
    )
    .orderBy(desc(queues.queuedAt))
    .limit(1);
  return row ? (queueDoc(row) as { _id: string; queueNumber?: string; status: QueueStatus; awayReason?: 'lab' | 'missed' }) : null;
}

/** Everyone in consult at the clinic, for the one-consult-per-line rule. */
export async function entriesInConsult(
  tenantId: string,
  db: DbOrTx = getDb()
): Promise<{ _id: string; doctor: string | null; patientName?: string; queueNumber: string }[]> {
  const rows = await db
    .select({ id: queues.id, doctorId: queues.doctorId, patientName: queues.patientName, queueNumber: queues.queueNumber })
    .from(queues)
    .where(and(eq(queues.tenantId, tenantId), eq(queues.status, 'in-progress')));
  return rows.map((r) => ({ _id: r.id, doctor: r.doctorId, patientName: r.patientName ?? undefined, queueNumber: r.queueNumber ?? '' }));
}

/** Waiting entries ahead of `entry` in its line (same doctor, or both unassigned). */
export async function countWaitingAhead(
  tenantId: string,
  entry: { doctor?: string | null; priority?: number | null; queuedAt: Date | string },
  db: DbOrTx = getDb()
): Promise<number> {
  const p = entry.priority ?? 0;
  const at = new Date(entry.queuedAt);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(queues)
    .where(
      and(
        eq(queues.tenantId, tenantId),
        eq(queues.status, 'waiting'),
        entry.doctor ? eq(queues.doctorId, lower(entry.doctor)) : isNull(queues.doctorId),
        or(gt(queues.priority, p), and(eq(queues.priority, p), lt(queues.queuedAt, at)))
      )
    );
  return row?.n ?? 0;
}

/** Each doctor's average consult today in minutes, with how many ('none' for unassigned). */
export async function consultAverages(
  tenantId: string,
  todayStart: Date,
  db: DbOrTx = getDb()
): Promise<{ doctor: string; avg: number; n: number }[]> {
  // A day back on queuedAt covers a patient who joined last night and was seen this morning.
  const since = new Date(todayStart.getTime() - 24 * 60 * 60 * 1000);
  const rows = await db
    .select({
      doctor: queues.doctorId,
      avg: sql<number>`avg(extract(epoch from (${queues.completedAt} - ${queues.startedAt})) / 60)::float8`,
      n: sql<number>`count(*)::int`,
    })
    .from(queues)
    .where(
      and(
        eq(queues.tenantId, tenantId),
        eq(queues.status, 'completed'),
        gte(queues.priority, 0),
        gte(queues.queuedAt, since),
        gte(queues.startedAt, todayStart),
        isNotNull(queues.completedAt)
      )
    )
    .groupBy(queues.doctorId);
  return rows.map((r) => ({ doctor: r.doctor ?? 'none', avg: Number(r.avg), n: Number(r.n) }));
}

/** The first checked-in waiting patient of a line (a doctor's, or the unassigned one). */
export async function firstCheckedInWaiting(tenantId: string, doctorId: string | null, db: DbOrTx = getDb()): Promise<string | null> {
  const [row] = await db
    .select({ id: queues.id })
    .from(queues)
    .where(
      and(
        eq(queues.tenantId, tenantId),
        eq(queues.status, 'waiting'),
        eq(queues.checkedIn, true),
        doctorId ? eq(queues.doctorId, lower(doctorId)) : isNull(queues.doctorId)
      )
    )
    .orderBy(...QUEUE_ORDER)
    .limit(1);
  return row?.id ?? null;
}

// ── Numbers ──────────────────────────────────────────────────────────────────────────────

export function queuePrefix(queueType: string | undefined): string {
  return queueType === 'appointment' ? 'A' : queueType === 'walk-in' ? 'W' : 'F';
}

/**
 * Next queue number of a clinic, e.g. "A20261016-007": per queue type and clinic-local day
 * (counter `queue:<prefix>:<yyyy-MM-dd>`), seeded from the numbers already given out that day.
 */
export async function nextQueueNumber(
  tenantId: string,
  queueType: string | undefined,
  tz: string,
  at: Date = new Date(),
  db: DbOrTx = getDb()
): Promise<string> {
  const tid = lower(String(tenantId));
  const prefix = queuePrefix(queueType);
  const ymd = formatInTz(at, 'yyyy-MM-dd', tz);
  const stem = `${prefix}${ymd.replace(/-/g, '')}-`;
  const seq = await nextSequence(
    tid,
    `queue:${prefix}:${ymd}`,
    async () => {
      const [row] = await db
        .select({ max: sql<number | null>`max(substring(${queues.queueNumber} from ${stem.length + 1}::int)::int)` })
        .from(queues)
        .where(and(eq(queues.tenantId, tid), sql`${queues.queueNumber} ~ ${`^${stem}[0-9]+$`}`));
      return Number(row?.max ?? 0);
    },
    db
  );
  return `${stem}${String(seq).padStart(3, '0')}`;
}

// ── Writing ──────────────────────────────────────────────────────────────────────────────

export type NewQueueRow = {
  tenantId: string;
  queueNumber: string;
  patient: { id: string; firstName: string; lastName: string };
  queueType: QueueType;
  appointmentId?: string | null;
  visitId?: string | null;
  doctorId?: string | null;
  roomId?: string | null;
  priority?: number;
  notes?: string | null;
  checkIn?: { method: NonNullable<QueueRow['checkInMethod']> };
};

/** Inserts an entry with its check-in QR (which carries the entry's own id). */
export async function insertQueueEntry(input: NewQueueRow, db: DbOrTx = getDb()): Promise<QueueRow> {
  const id = newId();
  const now = new Date();
  const opt = (v?: string | null) => (v ? lower(String(v)) : null);
  const [row] = await db
    .insert(queues)
    .values({
      id,
      tenantId: input.tenantId,
      queueNumber: input.queueNumber,
      patientId: lower(input.patient.id),
      patientName: `${input.patient.firstName} ${input.patient.lastName}`,
      appointmentId: opt(input.appointmentId),
      visitId: opt(input.visitId),
      doctorId: opt(input.doctorId),
      roomId: opt(input.roomId),
      queueType: input.queueType,
      priority: input.priority ?? 0,
      notes: input.notes ?? null,
      checkedIn: !!input.checkIn,
      checkedInAt: input.checkIn ? now : null,
      checkInMethod: input.checkIn?.method ?? null,
      status: 'waiting',
      queuedAt: now,
      qrCode: JSON.stringify({
        queueId: id,
        patientId: lower(input.patient.id),
        appointmentId: input.appointmentId ? lower(String(input.appointmentId)) : null,
        timestamp: now.getTime(),
      }),
    })
    .returning();
  return row;
}

export type SeatResult = { seated: true; row: QueueRow } | { seated: false; live: Pick<QueueRow, 'id' | 'queueNumber' | 'checkedIn'> };

/**
 * Adds a patient to the clinic's queue with the next number, unless they already have a live
 * entry: that one is returned instead. Seating the same patient is done one at a time, so two
 * desks (or a double click) can't both do it.
 */
export async function seatPatientOnce(input: Omit<NewQueueRow, 'queueNumber'>, tz: string, db: DbOrTx = getDb()): Promise<SeatResult> {
  return db.transaction(async (tx) => {
    const key = `queue-seat:${lower(input.tenantId)}:${lower(input.patient.id)}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const live = await liveEntryOfPatient(input.tenantId, input.patient.id, tx);
    if (live) return { seated: false as const, live };
    const queueNumber = await nextQueueNumber(input.tenantId, input.queueType, tz, new Date(), tx);
    return { seated: true as const, row: await insertQueueEntry({ ...input, queueNumber }, tx) };
  });
}

export type QueueValues = Partial<Omit<typeof queues.$inferInsert, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>>;

/** Minutes in consult, as the Mongoose pre-save hook worked it out for a completed entry. */
function consultDuration(merged: Pick<QueueRow, 'status' | 'startedAt' | 'completedAt'>): number | undefined {
  if (merged.status !== 'completed' || !merged.startedAt || !merged.completedAt) return undefined;
  return Math.round((new Date(merged.completedAt).getTime() - new Date(merged.startedAt).getTime()) / 60_000);
}

/**
 * Saves changes to an entry read as `current`. With `guardStatus`, only while its status is still
 * the one read (throws QueueChangedError otherwise). Throws ConsultTakenError when the doctor is
 * already in consult. Returns the saved row.
 */
export async function updateQueueEntry(
  current: QueueRow,
  set: QueueValues,
  opts: { guardStatus?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<QueueRow> {
  const values: QueueValues = { ...set };
  const duration = consultDuration({ ...current, ...values } as QueueRow);
  if (duration !== undefined) values.consultationDuration = duration;
  if (!Object.keys(values).length) return current;
  try {
    const [row] = await db
      .update(queues)
      .set(values)
      .where(
        and(
          eq(queues.id, current.id),
          current.tenantId ? eq(queues.tenantId, current.tenantId) : isNull(queues.tenantId),
          opts.guardStatus ? eq(queues.status, current.status) : undefined
        )
      )
      .returning();
    if (!row) throw new QueueChangedError();
    return row;
  } catch (error) {
    if (consultTaken(error)) throw new ConsultTakenError();
    throw error;
  }
}

/** Merges vitals into an entry's own (new values win). Returns the row, or null. */
export async function mergeQueueVitals(
  tenantId: string,
  id: string,
  vitals: Record<string, unknown>,
  db: DbOrTx = getDb()
): Promise<QueueRow | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .update(queues)
    .set({ vitals: sql`coalesce(${queues.vitals}, '{}'::jsonb) || ${JSON.stringify(vitals)}::jsonb` })
    .where(and(eq(queues.tenantId, tenantId), eq(queues.id, lower(id))))
    .returning();
  return row ?? null;
}

/** Cancels an entry (the queue's DELETE). Returns the row, or null. */
export async function cancelQueueEntry(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<QueueRow | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .update(queues)
    .set({ status: 'cancelled' })
    .where(and(eq(queues.tenantId, tenantId), eq(queues.id, lower(id))))
    .returning();
  return row ?? null;
}

/**
 * Calls a waiting entry into consult, only while it is still waiting (a desk clicking Call in at
 * the same moment wins cleanly). Returns the row, or null. Throws ConsultTakenError.
 */
export async function callInWaiting(
  tenantId: string,
  id: string,
  doctorId: string | null,
  db: DbOrTx = getDb()
): Promise<QueueRow | null> {
  const now = new Date();
  try {
    const [row] = await db
      .update(queues)
      .set({ status: 'in-progress', startedAt: now, calledAt: now, ...(doctorId ? { doctorId: lower(doctorId) } : {}) })
      .where(and(eq(queues.tenantId, tenantId), eq(queues.id, lower(id)), eq(queues.status, 'waiting')))
      .returning();
    return row ?? null;
  } catch (error) {
    if (consultTaken(error)) throw new ConsultTakenError();
    throw error;
  }
}

/** Sets each waiting entry's estimate, and clears it on away ones; only rows that changed. */
export async function saveWaitEstimates(
  tenantId: string,
  writes: { id: string; minutes: number | null }[],
  db: DbOrTx = getDb()
): Promise<void> {
  if (!writes.length) return;
  await db.transaction(async (tx) => {
    for (const w of writes) {
      await tx
        .update(queues)
        .set({ estimatedWaitTime: w.minutes })
        .where(and(eq(queues.tenantId, tenantId), eq(queues.id, w.id), eq(queues.status, w.minutes === null ? 'away' : 'waiting')));
    }
  });
}

/** Claims the "you're Nth in line" push for an entry; false when it was already sent. */
export async function claimPositionNotice(id: string, position: number, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(queues)
    .set({ positionNotified: position })
    .where(
      and(
        eq(queues.id, id),
        eq(queues.status, 'waiting'),
        or(isNull(queues.positionNotified), gt(queues.positionNotified, position))
      )
    )
    .returning({ id: queues.id });
  return rows.length === 1;
}

/** Moves a waiting entry to another doctor, only if it is still with `fromDoctor`. */
export async function reassignWaitingDoctor(
  tenantId: string,
  id: string,
  fromDoctor: string,
  toDoctor: string,
  db: DbOrTx = getDb()
): Promise<boolean> {
  const rows = await db
    .update(queues)
    .set({ doctorId: toDoctor })
    .where(and(eq(queues.tenantId, tenantId), eq(queues.id, id), eq(queues.status, 'waiting'), eq(queues.doctorId, fromDoctor)))
    .returning({ id: queues.id });
  return rows.length === 1;
}

export async function setQueueRoom(tenantId: string, id: string, roomId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(queues).set({ roomId }).where(and(eq(queues.tenantId, tenantId), eq(queues.id, id)));
}

/**
 * Closes the patient's live entry when their appointment is completed, cancelled or missed: the
 * given entry, else the newest one linked to the appointment. Returns whether one closed.
 */
export async function closeLiveEntryForAppointment(
  tenantId: string,
  q: { patientId: string; appointmentId: string; queueId?: string | null; status: 'completed' | 'cancelled' | 'no-show' },
  db: DbOrTx = getDb()
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(queues)
      .where(
        and(
          eq(queues.tenantId, tenantId),
          eq(queues.patientId, lower(q.patientId)),
          inArray(queues.status, LIVE_STATUSES),
          q.queueId ? eq(queues.id, lower(q.queueId)) : eq(queues.appointmentId, lower(q.appointmentId))
        )
      )
      .orderBy(desc(queues.queuedAt))
      .limit(1)
      .for('update');
    if (!row) return false;
    const set: QueueValues = { status: q.status };
    if (q.status === 'completed') set.completedAt = new Date();
    await updateQueueEntry(row, set, {}, tx);
    return true;
  });
}

/**
 * The end-of-day close of a clinic's entries that joined in [start, end]: in consult and at the
 * lab become completed, not-here ones no-show, the rest of the line `waitingStatus`. Returns how
 * many each step changed.
 */
export async function closeQueueDay(
  tenantId: string,
  range: { start: Date; end: Date },
  waitingStatus: 'completed' | 'cancelled',
  now: Date = new Date(),
  db: DbOrTx = getDb()
): Promise<number[]> {
  const base = and(eq(queues.tenantId, tenantId), gte(queues.queuedAt, range.start), lte(queues.queuedAt, range.end));
  return db.transaction(async (tx) => {
    const done = await tx
      .update(queues)
      .set({ status: 'completed', completedAt: now, completionNotes: 'Auto-closed by end-of-day cleanup' })
      .where(
        and(
          base,
          inArray(queues.status, ['in-progress', 'away']),
          or(isNull(queues.awayReason), ne(queues.awayReason, 'missed'))
        )
      )
      .returning({ id: queues.id });
    const notHere = await tx
      .update(queues)
      .set({ status: 'no-show', completionNotes: 'Auto-closed by end-of-day cleanup (did not come back)' })
      .where(and(base, eq(queues.status, 'away'), eq(queues.awayReason, 'missed')))
      .returning({ id: queues.id });
    const waiting = await tx
      .update(queues)
      .set({ status: waitingStatus, completionNotes: 'Auto-closed by end-of-day cleanup (not seen)' })
      .where(and(base, eq(queues.status, 'waiting')))
      .returning({ id: queues.id });
    return [done.length, notHere.length, waiting.length];
  });
}

/** Whether the appointment was served in the queue (an entry for it completed or in consult). */
export async function appointmentServedInQueue(tenantId: string, appointmentId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db
    .select({ id: queues.id })
    .from(queues)
    .where(
      and(
        eq(queues.tenantId, tenantId),
        eq(queues.appointmentId, lower(appointmentId)),
        inArray(queues.status, ['completed', 'in-progress'])
      )
    )
    .limit(1);
  return !!row;
}

/**
 * Whether the patient came for the appointment: an entry for it, or any entry of theirs that day,
 * not cancelled or missed.
 */
export async function attendedInQueue(
  tenantId: string,
  q: { appointmentId: string; patientId: string; start: Date; end: Date },
  db: DbOrTx = getDb()
): Promise<boolean> {
  const [row] = await db
    .select({ id: queues.id })
    .from(queues)
    .where(
      and(
        eq(queues.tenantId, tenantId),
        notInArray(queues.status, ['cancelled', 'no-show']),
        or(
          eq(queues.appointmentId, lower(q.appointmentId)),
          and(eq(queues.patientId, lower(q.patientId)), gte(queues.queuedAt, q.start), lte(queues.queuedAt, q.end))
        )
      )
    )
    .limit(1);
  return !!row;
}

// ── Rooms page ───────────────────────────────────────────────────────────────────────────

/** Who is in each room or waiting for it now, with the doctor's name. */
export async function liveRoomEntries(
  tenantId: string,
  db: DbOrTx = getDb()
): Promise<{ room: string; status: QueueStatus; queueNumber: string; startedAt: Date | null; doctor: { firstName: string; lastName: string } | null }[]> {
  const rows = await db
    .select({
      room: queues.roomId,
      status: queues.status,
      queueNumber: queues.queueNumber,
      startedAt: queues.startedAt,
      firstName: doctors.firstName,
      lastName: doctors.lastName,
    })
    .from(queues)
    .leftJoin(doctors, and(eq(doctors.id, queues.doctorId), eq(doctors.tenantId, tenantId)))
    .where(and(eq(queues.tenantId, tenantId), isNotNull(queues.roomId), inArray(queues.status, ['in-progress', 'waiting'])));
  return rows.map((r) => ({
    room: r.room!,
    status: r.status,
    queueNumber: r.queueNumber ?? '',
    startedAt: r.startedAt,
    doctor: r.firstName != null ? { firstName: r.firstName, lastName: r.lastName ?? '' } : null,
  }));
}

/** Entries per room: all of them, or only consults completed since `completedSince`. */
export async function queueCountsByRoom(
  tenantId: string,
  completedSince?: Date,
  db: DbOrTx = getDb()
): Promise<{ room: string; n: number }[]> {
  const rows = await db
    .select({ room: queues.roomId, n: sql<number>`count(*)::int` })
    .from(queues)
    .where(
      and(
        eq(queues.tenantId, tenantId),
        isNotNull(queues.roomId),
        completedSince ? and(eq(queues.status, 'completed'), gte(queues.completedAt, completedSince)) : undefined
      )
    )
    .groupBy(queues.roomId);
  return rows.map((r) => ({ room: r.room!, n: Number(r.n) }));
}
