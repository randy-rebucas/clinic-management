import 'server-only';

import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { nextSequence, formatCode } from '@/lib/db/counters';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import {
  appointments,
  doctors,
  documentRequests,
  invoicePayments,
  invoices,
  labResults,
  patientMessages,
  patients,
  prescriptions,
  queues,
  rooms,
  specializations,
  users,
  visits,
  waitlistEntries,
} from '@/lib/db/schema';
import { inScope, type RecordScope } from '@/lib/data/patient-app';
import { ACTIVE_STATUSES, appointmentDoc, type AppointmentRow, type AppointmentStatus } from '@/lib/data/appointments';
import { queueDoc, type QueueRow } from '@/lib/data/queue';
import { documentRequestFields, type DocumentRequestDoc, type DocumentRequestKind, type DocumentRequestRow } from '@/lib/data/document-requests';
import type { WaitlistRow } from '@/lib/data/waitlist';

/**
 * The patient app's scheduling reads and writes (Postgres): its appointments and bookings,
 * check-in and queue place, waitlist, document requests and the derived notification feed.
 * Replaces the models/* calls of app/api/patients/me/{appointments,check-in,queue,waitlist,
 * document-requests,notifications} and app/api/patients/appointments.
 *
 * Reads come back in the Mongo lean shape the routes returned (`_id`, `patient`, `doctor`, …).
 */

const lower = (id: string) => id.toLowerCase();
const hexes = (ids: unknown[]) => [...new Set(ids.filter(Boolean).map((id) => lower(String(id))))].filter(isHexId);

function compact(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

/** "Clinic in scope" for a write: only clinics the patient is registered at (never unrestricted). */
const memberScope = (patientIds: string[], tenantIds: string[]): RecordScope => ({ patientIds, tenantIds });

// ── Doctors ──────────────────────────────────────────────────────────────────────────────

export type PatientDoctorRef = { _id: string; firstName: string; lastName: string; specializationId?: { _id: string; name: string } | null };

/**
 * Doctors as the patient routes populated them (`firstName lastName specializationId` with the
 * specialty's name): `specializationId` is left out when the doctor has none, null when it
 * points at a removed specialty. `tenantId` narrows to that clinic's doctors (a populate `match`).
 */
export async function patientDoctorRefs(
  ids: unknown[],
  opts: { tenantId?: string; specialty?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<Map<string, PatientDoctorRef>> {
  const wanted = hexes(ids);
  if (!wanted.length) return new Map();
  const rows = await db
    .select({
      id: doctors.id,
      firstName: doctors.firstName,
      lastName: doctors.lastName,
      specId: doctors.specializationId,
      specRowId: specializations.id,
      specName: specializations.name,
    })
    .from(doctors)
    .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
    .where(and(inArray(doctors.id, wanted), opts.tenantId ? eq(doctors.tenantId, lower(opts.tenantId)) : undefined));
  return new Map(
    rows.map((d) => {
      const ref: PatientDoctorRef = { _id: d.id, firstName: d.firstName, lastName: d.lastName };
      if (opts.specialty !== false && d.specId) ref.specializationId = d.specRowId ? { _id: d.specRowId, name: d.specName! } : null;
      return [d.id, ref];
    })
  );
}

export type BookingDoctor = {
  _id: string;
  tenantId: string | null;
  firstName: string;
  lastName: string;
  status: string;
  schedule: unknown;
  availabilityOverrides: unknown;
};

const bookingDoctorColumns = {
  _id: doctors.id,
  tenantId: doctors.tenantId,
  firstName: doctors.firstName,
  lastName: doctors.lastName,
  status: doctors.status,
  schedule: doctors.schedule,
  availabilityOverrides: doctors.availabilityOverrides,
};

/** An active doctor by id, whatever the clinic (the patient books with a doctor, at its clinic). */
export async function activeDoctorById(id: string, tenantId?: string, db: DbOrTx = getDb()): Promise<BookingDoctor | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select(bookingDoctorColumns)
    .from(doctors)
    .where(and(eq(doctors.id, lower(id)), eq(doctors.status, 'active'), tenantId ? eq(doctors.tenantId, lower(tenantId)) : undefined))
    .limit(1);
  return (row as BookingDoctor) ?? null;
}

/** The clinic's active doctors for the booking screen, with their specialty, hours and time off. */
export async function bookableDoctors(tenantId: string, db: DbOrTx = getDb()) {
  const rows = await db
    .select({
      ...bookingDoctorColumns,
      specId: doctors.specializationId,
      specRowId: specializations.id,
      specName: specializations.name,
    })
    .from(doctors)
    .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
    .where(and(eq(doctors.tenantId, lower(tenantId)), eq(doctors.status, 'active')))
    .orderBy(asc(doctors.createdAt), asc(doctors.id));
  return rows.map(({ specId, specRowId, specName, tenantId: _t, status: _s, ...d }) => ({
    ...d,
    ...(specId ? { specializationId: specRowId ? { _id: specRowId, name: specName } : null } : {}),
  })) as Array<Record<string, any> & { _id: string; schedule?: any; availabilityOverrides?: any }>;
}

/** The active logins of a doctor profile (told about a patient's cancel or move). */
export async function activeDoctorUserIds(tenantId: string, doctorId: string, db: DbOrTx = getDb()): Promise<string[]> {
  if (!isHexId(doctorId)) return [];
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.tenantId, lower(tenantId)), eq(users.doctorProfileId, lower(doctorId)), eq(users.status, 'active')));
  return rows.map((r) => r.id);
}

// ── Appointments ─────────────────────────────────────────────────────────────────────────

/** What the patient sees of an appointment: no staff notes or creator; the doctor populated. */
async function patientAppointmentDocs(rows: AppointmentRow[], db: DbOrTx): Promise<Record<string, any>[]> {
  const refs = await patientDoctorRefs(rows.map((r) => r.doctorId), {}, db);
  return rows.map((row) => {
    const { notes: _n, createdBy: _c, ...doc } = appointmentDoc(row) as Record<string, any>;
    if (row.doctorId) doc.doctor = refs.get(row.doctorId) ?? null;
    return doc;
  });
}

/** The patient's appointments, newest day first (as Mongo sorted: missing dates last). */
export async function patientAppointmentPage(
  scope: RecordScope,
  q: { status?: AppointmentStatus; skip: number; limit: number },
  db: DbOrTx = getDb()
): Promise<{ docs: Record<string, any>[]; total: number }> {
  const where = and(inScope(appointments.patientId, appointments.tenantId, scope), q.status ? eq(appointments.status, q.status) : undefined);
  const [rows, [{ n }]] = await Promise.all([
    db
      .select()
      .from(appointments)
      .where(where)
      .orderBy(
        sql`${appointments.appointmentDate} desc nulls last`,
        sql`${appointments.scheduledAt} desc nulls last`,
        desc(appointments.createdAt),
        desc(appointments.id)
      )
      .offset(q.skip)
      .limit(q.limit),
    db.select({ n: sql<number>`count(*)::int` }).from(appointments).where(where),
  ]);
  return { docs: await patientAppointmentDocs(rows, db), total: n };
}

/** One of the patient's appointments (patient view), or null. */
export async function patientAppointment(scope: RecordScope, id: string, db: DbOrTx = getDb()): Promise<Record<string, any> | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select()
    .from(appointments)
    .where(and(eq(appointments.id, lower(id)), inScope(appointments.patientId, appointments.tenantId, scope)))
    .limit(1);
  return row ? (await patientAppointmentDocs([row], db))[0] : null;
}

/** The stored row of one of the patient's appointments at one of their clinics (for a change). */
export async function patientAppointmentRow(
  patientIds: string[],
  tenantIds: string[],
  id: string,
  db: DbOrTx = getDb()
): Promise<AppointmentRow | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select()
    .from(appointments)
    .where(and(eq(appointments.id, lower(id)), inScope(appointments.patientId, appointments.tenantId, memberScope(patientIds, tenantIds))))
    .limit(1);
  return row ?? null;
}

/**
 * A booked appointment as the patient booking routes return it: all its fields, the patient
 * (firstName lastName email phone patientCode, when at this clinic) and the doctor (with its
 * specialty, when this clinic's) populated.
 */
export async function bookingDoc(row: AppointmentRow, db: DbOrTx = getDb()): Promise<Record<string, any>> {
  const tenantId = row.tenantId ?? '';
  const doc = appointmentDoc(row) as Record<string, any>;
  const [person, refs] = await Promise.all([
    db
      .select({ _id: patients.id, firstName: patients.firstName, lastName: patients.lastName, email: patients.email, phone: patients.phone, patientCode: patients.patientCode })
      .from(patients)
      .where(
        and(
          eq(patients.id, row.patientId),
          sql`exists (select 1 from patient_tenants pt where pt.patient_id = ${sql.raw('"patients"."id"')} and pt.tenant_id = ${tenantId})`
        )
      )
      .limit(1),
    patientDoctorRefs([row.doctorId], { tenantId: tenantId || undefined }, db),
  ]);
  doc.patient = person[0] ? compact(person[0]) : null;
  if (row.doctorId) doc.doctor = refs.get(row.doctorId) ?? null;
  return doc;
}

/** The patient already has an active appointment at that clinic-local day and time. */
export async function patientHasAppointmentAt(
  tenantId: string,
  patientId: string,
  day: { start: Date; end: Date },
  appointmentTime: string,
  excludeId?: string,
  db: DbOrTx = getDb()
): Promise<boolean> {
  const [row] = await db
    .select({ id: appointments.id })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, lower(tenantId)),
        eq(appointments.patientId, lower(patientId)),
        gte(appointments.appointmentDate, day.start),
        lte(appointments.appointmentDate, day.end),
        eq(appointments.appointmentTime, appointmentTime),
        inArray(appointments.status, ACTIVE_STATUSES),
        excludeId && isHexId(excludeId) ? ne(appointments.id, lower(excludeId)) : undefined
      )
    )
    .limit(1);
  return !!row;
}

export async function countPendingAppointmentsOf(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<number> {
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(appointments)
    .where(and(eq(appointments.tenantId, lower(tenantId)), eq(appointments.patientId, lower(patientId)), eq(appointments.status, 'pending')));
  return n;
}

/** `notes` with a line added (a newline before it when there were notes). */
const appendNote = (line: string) =>
  sql`case when coalesce(${appointments.notes}, '') <> '' then ${appointments.notes} || E'\n' else '' end || ${line}`;

const CLOSED_STATUSES: AppointmentStatus[] = ['completed', 'cancelled', 'no-show'];

/** Cancel while it is still open (a status staff set meanwhile is never overwritten); null when it closed meanwhile. */
export async function cancelPatientAppointment(tenantId: string, id: string, note: string, db: DbOrTx = getDb()): Promise<AppointmentRow | null> {
  const [row] = await db
    .update(appointments)
    .set({ status: 'cancelled', notes: appendNote(note), updatedAt: new Date() })
    .where(and(eq(appointments.tenantId, lower(tenantId)), eq(appointments.id, lower(id)), notInArray(appointments.status, CLOSED_STATUSES)))
    .returning();
  return row ?? null;
}

/** The patient's booking took a slot already taken (the active doctor/time unique index). */
export function isSlotIndexViolation(error: unknown): boolean {
  const e = pgError(error);
  return e?.code === UNIQUE_VIOLATION && e.constraint === 'appointments_active_doctor_slot_uq';
}

/**
 * Move an appointment to another day and time, back to `pending`, its reminders reset, only if
 * nobody changed it since it was read (status still active, same day and time). Null when it
 * changed meanwhile. Throws the unique violation when the slot was taken (isSlotIndexViolation).
 */
export async function reschedulePatientAppointment(
  tenantId: string,
  id: string,
  from: { appointmentDate: Date; appointmentTime: string },
  to: { appointmentDate: Date; appointmentTime: string; note: string },
  db: DbOrTx = getDb()
): Promise<AppointmentRow | null> {
  const [row] = await db
    .update(appointments)
    .set({
      appointmentDate: to.appointmentDate,
      appointmentTime: to.appointmentTime,
      status: 'pending',
      notes: appendNote(to.note),
      reminderSentAt: null,
      reminderClaimedAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(appointments.tenantId, lower(tenantId)),
        eq(appointments.id, lower(id)),
        inArray(appointments.status, ACTIVE_STATUSES),
        eq(appointments.appointmentDate, from.appointmentDate),
        eq(appointments.appointmentTime, from.appointmentTime)
      )
    )
    .returning();
  return row ?? null;
}

// ── Check-in and queue ───────────────────────────────────────────────────────────────────

const LIVE_QUEUE: QueueRow['status'][] = ['waiting', 'in-progress', 'away'];
const ARRIVABLE: AppointmentStatus[] = ['pending', 'scheduled', 'confirmed', 'rescheduled'];

/** The patient's newest live queue entry in scope (any of their records), if any. */
export async function livePatientQueueRow(scope: RecordScope, db: DbOrTx = getDb()): Promise<QueueRow | null> {
  const [row] = await db
    .select()
    .from(queues)
    .where(and(inScope(queues.patientId, queues.tenantId, scope), inArray(queues.status, LIVE_QUEUE)))
    .orderBy(desc(queues.queuedAt), desc(queues.id))
    .limit(1);
  return row ?? null;
}

/** Mark an entry checked in from the app (once). */
export async function markQueueCheckedIn(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(queues)
    .set({ checkedIn: true, checkedInAt: new Date(), checkInMethod: 'app', updatedAt: new Date() })
    .where(and(eq(queues.id, lower(id)), or(ne(queues.checkedIn, true), isNull(queues.checkedIn))));
}

/** The first in-person appointment the patient can arrive for at the clinic today ([start, end]). */
export async function arrivableAppointmentToday(
  tenantId: string,
  patientIds: string[],
  day: { start: Date; end: Date },
  db: DbOrTx = getDb()
): Promise<{ _id: string; patient: string; doctor: string | null } | null> {
  if (!patientIds.length) return null;
  const [row] = await db
    .select({ _id: appointments.id, patient: appointments.patientId, doctor: appointments.doctorId })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, lower(tenantId)),
        inArray(appointments.patientId, patientIds.map(lower)),
        inArray(appointments.status, ARRIVABLE),
        ne(appointments.modality, 'teleconsult'),
        or(
          and(gte(appointments.appointmentDate, day.start), lte(appointments.appointmentDate, day.end)),
          and(gte(appointments.scheduledAt, day.start), lte(appointments.scheduledAt, day.end))
        )
      )
    )
    // Mongo's ascending sort put missing values first.
    .orderBy(sql`${appointments.appointmentTime} asc nulls first`, sql`${appointments.scheduledAt} asc nulls first`, asc(appointments.id))
    .limit(1);
  return row ?? null;
}

/**
 * A queue entry as the patient app shows it: the entry's fields, `doctor` { _id, firstName,
 * lastName } and `room` { _id, name } populated (null when not the entry's clinic's, with
 * `sameClinic`).
 */
export async function patientQueueDoc(row: QueueRow, opts: { sameClinic?: boolean } = {}, db: DbOrTx = getDb()): Promise<Record<string, any>> {
  const doc = queueDoc(row) as Record<string, any>;
  const tenant = opts.sameClinic && row.tenantId ? lower(row.tenantId) : undefined;
  const [doc0, room0] = await Promise.all([
    row.doctorId
      ? db
          .select({ _id: doctors.id, firstName: doctors.firstName, lastName: doctors.lastName })
          .from(doctors)
          .where(and(eq(doctors.id, row.doctorId), tenant ? eq(doctors.tenantId, tenant) : undefined))
          .limit(1)
      : Promise.resolve([]),
    row.roomId
      ? db
          .select({ _id: rooms.id, name: rooms.name })
          .from(rooms)
          .where(and(eq(rooms.id, row.roomId), tenant ? eq(rooms.tenantId, tenant) : undefined))
          .limit(1)
      : Promise.resolve([]),
  ]);
  if (row.doctorId) doc.doctor = doc0[0] ? compact(doc0[0]) : null;
  if (row.roomId) doc.room = room0[0] ? compact(room0[0]) : null;
  return doc;
}

export async function getQueueRowById(id: string, db: DbOrTx = getDb()): Promise<QueueRow | null> {
  if (!isHexId(id)) return null;
  const [row] = await db.select().from(queues).where(eq(queues.id, lower(id))).limit(1);
  return row ?? null;
}

// ── Waitlist ─────────────────────────────────────────────────────────────────────────────

/** A waitlist entry in its Mongo field names, the doctor populated as the patient routes did. */
async function waitlistDocs(rows: WaitlistRow[], db: DbOrTx): Promise<Record<string, any>[]> {
  const refs = await patientDoctorRefs(rows.map((r) => r.doctorId), {}, db);
  return rows.map((r) => {
    const doc = compact({
      _id: r.id,
      tenantId: r.tenantId,
      patient: r.patientId,
      preferredDate: r.preferredDate,
      preferredTime: r.preferredTime,
      status: r.status,
      filledAppointmentId: r.filledAppointmentId,
      filledAt: r.filledAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }) as Record<string, any>;
    if (r.doctorId) doc.doctor = refs.get(r.doctorId) ?? null;
    return doc;
  });
}

/** The patient's waiting entries in scope and those filled since `filledSince`, newest first (50). */
export async function patientWaitlist(scope: RecordScope, filledSince: Date, db: DbOrTx = getDb()): Promise<Record<string, any>[]> {
  const rows = await db
    .select()
    .from(waitlistEntries)
    .where(
      and(
        inScope(waitlistEntries.patientId, waitlistEntries.tenantId, scope),
        or(eq(waitlistEntries.status, 'waiting'), and(eq(waitlistEntries.status, 'filled'), gte(waitlistEntries.filledAt, filledSince)))
      )
    )
    .orderBy(desc(waitlistEntries.createdAt), desc(waitlistEntries.id))
    .limit(50);
  return waitlistDocs(rows, db);
}

/** Every waiting entry of these records, at any clinic (the per-person limit). */
export async function waitingEntriesOf(
  patientIds: string[],
  db: DbOrTx = getDb()
): Promise<{ _id: string; tenantId: string; patient: string; doctor?: string; preferredDate?: Date; status: 'waiting' }[]> {
  if (!patientIds.length) return [];
  const rows = await db
    .select({ id: waitlistEntries.id, tenantId: waitlistEntries.tenantId, patientId: waitlistEntries.patientId, doctorId: waitlistEntries.doctorId, preferredDate: waitlistEntries.preferredDate })
    .from(waitlistEntries)
    .where(and(inArray(waitlistEntries.patientId, patientIds.map(lower)), eq(waitlistEntries.status, 'waiting')));
  return rows.map(
    (r) =>
      compact({ _id: r.id, tenantId: r.tenantId, patient: r.patientId, doctor: r.doctorId, preferredDate: r.preferredDate, status: 'waiting' }) as {
        _id: string;
        tenantId: string;
        patient: string;
        doctor?: string;
        preferredDate?: Date;
        status: 'waiting';
      }
  );
}

/** Stop an entry waiting (`removed`); the entry as the patient sees it, or null when it wasn't waiting. */
export async function removeWaitlistEntry(scope: RecordScope, id: string, db: DbOrTx = getDb()): Promise<Record<string, any> | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .update(waitlistEntries)
    .set({ status: 'removed', updatedAt: new Date() })
    .where(and(eq(waitlistEntries.id, lower(id)), inScope(waitlistEntries.patientId, waitlistEntries.tenantId, scope), eq(waitlistEntries.status, 'waiting')))
    .returning();
  return row ? (await waitlistDocs([row], db))[0] : null;
}

/** One entry in the patient view (after a join). */
export async function waitlistEntryDoc(row: WaitlistRow, db: DbOrTx = getDb()): Promise<Record<string, any>> {
  return (await waitlistDocs([row], db))[0];
}

// ── Document requests ────────────────────────────────────────────────────────────────────

/** A request in its Mongo shape, `visit` populated { _id, visitCode, date } (null when gone). */
async function requestDocsWithVisit(rows: DocumentRequestRow[], db: DbOrTx): Promise<DocumentRequestDoc[]> {
  const visitIds = hexes(rows.map((r) => r.visitId));
  const vs = visitIds.length
    ? await db.select({ _id: visits.id, visitCode: visits.visitCode, date: visits.date }).from(visits).where(inArray(visits.id, visitIds))
    : [];
  const byId = new Map(vs.map((v) => [v._id, compact(v)]));
  return rows.map((r) => {
    const doc = documentRequestFields(r);
    if (r.visitId) doc.visit = byId.get(r.visitId) ?? null;
    return doc;
  });
}

/** The patient's requests in scope (of one kind), newest first (50). */
export async function patientDocumentRequests(
  scope: RecordScope,
  kind: DocumentRequestKind | undefined,
  db: DbOrTx = getDb()
): Promise<DocumentRequestDoc[]> {
  const rows = await db
    .select()
    .from(documentRequests)
    .where(and(inScope(documentRequests.patientId, documentRequests.tenantId, scope), kind ? eq(documentRequests.kind, kind) : undefined))
    .orderBy(desc(documentRequests.createdAt), desc(documentRequests.id))
    .limit(50);
  return requestDocsWithVisit(rows, db);
}

/** One of the patient's requests in scope (unpopulated), or null. */
export async function ownedDocumentRequestDoc(scope: RecordScope, id: string, db: DbOrTx = getDb()): Promise<DocumentRequestDoc | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select()
    .from(documentRequests)
    .where(and(eq(documentRequests.id, lower(id)), inScope(documentRequests.patientId, documentRequests.tenantId, scope)))
    .limit(1);
  return row ? documentRequestFields(row) : null;
}

/** Withdraw a pending request; the cancelled request (visit populated), or null once answered. */
export async function cancelDocumentRequest(id: string, db: DbOrTx = getDb()): Promise<DocumentRequestDoc | null> {
  const now = new Date();
  const [row] = await db
    .update(documentRequests)
    .set({ status: 'cancelled', decidedAt: now, updatedAt: now })
    .where(and(eq(documentRequests.id, lower(id)), eq(documentRequests.status, 'pending')))
    .returning();
  return row ? (await requestDocsWithVisit([row], db))[0] : null;
}

/** One of the person's own written-up visits (open or closed) at one of their clinics, to certify. */
export async function certifiableVisit(
  visitId: string,
  patientIds: string[],
  tenantIds: string[],
  db: DbOrTx = getDb()
): Promise<{ _id: string; tenantId: string; patient: string; visitCode?: string; date?: Date } | null> {
  if (!isHexId(visitId)) return null;
  const [row] = await db
    .select({ _id: visits.id, tenantId: visits.tenantId, patient: visits.patientId, visitCode: visits.visitCode, date: visits.date })
    .from(visits)
    .where(
      and(
        eq(visits.id, lower(visitId)),
        inScope(visits.patientId, visits.tenantId, memberScope(patientIds, tenantIds)),
        inArray(visits.status, ['open', 'closed'])
      )
    )
    .limit(1);
  return row ? (compact(row) as { _id: string; tenantId: string; patient: string; visitCode?: string; date?: Date }) : null;
}

export async function pendingDocumentRequestExists(
  tenantId: string,
  patientId: string,
  kind: DocumentRequestKind,
  db: DbOrTx = getDb()
): Promise<boolean> {
  const [row] = await db
    .select({ id: documentRequests.id })
    .from(documentRequests)
    .where(
      and(
        eq(documentRequests.tenantId, lower(tenantId)),
        eq(documentRequests.patientId, lower(patientId)),
        eq(documentRequests.kind, kind),
        eq(documentRequests.status, 'pending')
      )
    )
    .limit(1);
  return !!row;
}

/** A pending request already exists for this kind and clinic (the partial unique index). */
export class DocumentRequestPendingError extends Error {
  constructor() {
    super('A request like this is already waiting at the clinic.');
    this.name = 'DocumentRequestPendingError';
  }
}

/**
 * A patient's new request, with the next code of its kind at the clinic (e.g. MCR-000012,
 * counter `document_request:<kind>`, seeded from the highest code). Throws
 * DocumentRequestPendingError when one is already pending (two taps at once).
 */
export async function createPatientDocumentRequest(
  tenantId: string,
  patientId: string,
  values: {
    kind: DocumentRequestKind;
    prefix: string;
    purpose: DocumentRequestRow['purpose'];
    purposeNote?: string;
    visitId?: string;
    periodFrom?: string;
    periodTo?: string;
  },
  db: DbOrTx = getDb()
): Promise<DocumentRequestDoc> {
  const tid = lower(tenantId);
  const seq = await nextSequence(
    tid,
    `document_request:${values.kind}`,
    async () => {
      const [row] = await db
        .select({ max: sql<number | null>`max(substring(${documentRequests.requestCode} from '([0-9]+)$')::int)` })
        .from(documentRequests)
        .where(and(eq(documentRequests.tenantId, tid), eq(documentRequests.kind, values.kind)));
      return Number(row?.max ?? 0);
    },
    db
  );
  try {
    const [row] = await db
      .insert(documentRequests)
      .values({
        tenantId: tid,
        patientId: lower(patientId),
        kind: values.kind,
        requestCode: formatCode(values.prefix, seq),
        purpose: values.purpose,
        purposeNote: values.purposeNote || null,
        visitId: values.visitId ? lower(values.visitId) : null,
        periodFrom: values.periodFrom ?? null,
        periodTo: values.periodTo ?? null,
        status: 'pending',
      })
      .returning();
    return documentRequestFields(row);
  } catch (error) {
    const e = pgError(error);
    if (e?.code === UNIQUE_VIOLATION && e.constraint === 'document_requests_pending_uq') throw new DocumentRequestPendingError();
    throw error;
  }
}

// ── Notification feed ────────────────────────────────────────────────────────────────────

/** The records the patient's notification feed is derived from (each list newest first). */
export async function notificationFeedRecords(scope: RecordScope, since: Date, db: DbOrTx = getDb()) {
  const [apts, labs, unpaid, rxs, messages] = await Promise.all([
    db
      .select({
        _id: appointments.id,
        appointmentCode: appointments.appointmentCode,
        appointmentDate: appointments.appointmentDate,
        appointmentTime: appointments.appointmentTime,
        status: appointments.status,
        reason: appointments.reason,
        updatedAt: appointments.updatedAt,
      })
      .from(appointments)
      .where(
        and(
          inScope(appointments.patientId, appointments.tenantId, scope),
          gte(appointments.updatedAt, since),
          inArray(appointments.status, ['confirmed', 'cancelled', 'pending', 'scheduled'])
        )
      )
      .orderBy(desc(appointments.updatedAt), desc(appointments.id))
      .limit(20),
    db
      .select({
        _id: labResults.id,
        testType: labResults.requestTestType,
        status: labResults.status,
        abnormalFlags: labResults.abnormalFlags,
        orderDate: labResults.orderDate,
        updatedAt: labResults.updatedAt,
      })
      .from(labResults)
      .where(
        and(
          inScope(labResults.patientId, labResults.tenantId, scope),
          gte(labResults.updatedAt, since),
          inArray(labResults.status, ['completed', 'reviewed']),
          // Results still waiting for a clinician's review stay hidden (PATIENT_LAB_RESULT_VISIBLE).
          or(isNull(labResults.awaitingReview), ne(labResults.awaitingReview, true))
        )
      )
      .orderBy(desc(labResults.updatedAt), desc(labResults.id))
      .limit(10),
    db
      .select({
        _id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        total: invoices.total,
        status: invoices.status,
        createdAt: invoices.createdAt,
        updatedAt: invoices.updatedAt,
      })
      .from(invoices)
      .where(and(inScope(invoices.patientId, invoices.tenantId, scope), inArray(invoices.status, ['unpaid', 'partial'])))
      .orderBy(desc(invoices.createdAt), desc(invoices.id))
      .limit(10),
    db
      .select({ _id: prescriptions.id, status: prescriptions.status, issuedAt: prescriptions.issuedAt, createdAt: prescriptions.createdAt })
      .from(prescriptions)
      .where(and(inScope(prescriptions.patientId, prescriptions.tenantId, scope), gte(prescriptions.createdAt, since)))
      .orderBy(desc(prescriptions.createdAt), desc(prescriptions.id))
      .limit(10),
    db
      .select({
        _id: patientMessages.id,
        kind: patientMessages.kind,
        title: patientMessages.title,
        message: patientMessages.message,
        sender: patientMessages.sender,
        createdAt: patientMessages.createdAt,
      })
      .from(patientMessages)
      .where(and(inScope(patientMessages.patientId, patientMessages.tenantId, scope), gte(patientMessages.createdAt, since)))
      .orderBy(desc(patientMessages.createdAt), desc(patientMessages.id))
      .limit(30),
  ]);

  const invoiceIds = unpaid.map((i) => i._id);
  const pays = invoiceIds.length
    ? await db.select({ invoiceId: invoicePayments.invoiceId, amount: invoicePayments.amount }).from(invoicePayments).where(inArray(invoicePayments.invoiceId, invoiceIds))
    : [];
  const paysOf = new Map<string, { amount: number }[]>();
  for (const p of pays) paysOf.set(p.invoiceId, [...(paysOf.get(p.invoiceId) ?? []), { amount: Number(p.amount) }]);

  return {
    appointments: apts.map((a) => compact(a) as typeof a),
    labResults: labs.map(({ testType, ...l }) => ({ ...compact(l), ...(testType ? { request: { testType } } : {}) }) as Omit<typeof l, 'testType'> & {
      request?: { testType: string };
    }),
    invoices: unpaid.map((i) => ({ ...(compact(i) as typeof i), total: i.total == null ? undefined : Number(i.total), payments: paysOf.get(i._id) ?? [] })),
    prescriptions: rxs.map((r) => compact(r) as typeof r),
    messages: messages.map((m) => compact(m) as typeof m),
  };
}

/** The notification ids the patient marked read. */
export async function readNotificationIdsOf(patientId: string, db: DbOrTx = getDb()): Promise<string[]> {
  if (!isHexId(patientId)) return [];
  const [row] = await db.select({ ids: patients.readNotificationIds }).from(patients).where(eq(patients.id, lower(patientId))).limit(1);
  return row?.ids ?? [];
}

export async function setReadNotificationIds(patientId: string, ids: string[], db: DbOrTx = getDb()): Promise<void> {
  await db.update(patients).set({ readNotificationIds: ids }).where(eq(patients.id, lower(patientId)));
}

/** Add ids to the read list (no duplicates, in order), keeping the newest `max`. */
export async function addReadNotificationIds(patientId: string, ids: string[], max: number, db: DbOrTx = getDb()): Promise<void> {
  if (!isHexId(patientId)) return;
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ ids: patients.readNotificationIds })
      .from(patients)
      .where(eq(patients.id, lower(patientId)))
      .for('update');
    if (!row) return;
    const merged = [...row.ids];
    const seen = new Set(merged);
    for (const id of ids) if (!seen.has(id)) (seen.add(id), merged.push(id));
    if (merged.length === row.ids.length) return;
    await tx.update(patients).set({ readNotificationIds: merged.slice(-max) }).where(eq(patients.id, lower(patientId)));
  });
}

