import 'server-only';

import { and, asc, desc, eq, getTableColumns, inArray, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { FOREIGN_KEY_VIOLATION, pgError } from '@/lib/db/errors';
import { doctorInternalNotes, doctors, roles, specializations, users } from '@/lib/db/schema';
import type { AvailabilityOverride, DoctorPerformanceMetrics, WeeklyScheduleEntry } from '@/lib/db/schema';
import { ensureProfileAccount, sendAccountInvite, type PresetPassword, type ProfileAccountResult } from './profile-accounts';

/**
 * Doctor profiles (Postgres). Replaces models/Doctor and its post-save hook for /api/doctors,
 * the doctor's own signature, document signers and the doctor counts of the plan limits.
 *
 * API shape: what Mongoose `.lean()` gave, so the clients need no change. `_id` for the id,
 * `specializationId` populated as { _id, name, description, category } (null when unset), and
 * `internalNotes` as [{ _id, note, createdBy: { _id, name } | null, createdAt, isImportant }].
 * The signature image never leaves through these (Mongo: select:false), nor the stale
 * performance snapshot.
 */

export type DoctorStatus = 'active' | 'inactive' | 'on-leave';
export type DoctorRow = typeof doctors.$inferSelect;

const {
  signatureImage: _image,
  signatureUpdatedAt: _signedAt,
  performanceMetrics: _metrics,
  ...profileColumns
} = getTableColumns(doctors);

const specialtyJson = sql<{ _id: string; name: string; description: string | null; category: string | null } | null>`
  case when ${specializations.id} is null then null
  else json_build_object('_id', ${specializations.id}, 'name', ${specializations.name},
    'description', ${specializations.description}, 'category', ${specializations.category}) end`;

type ProfileRow = Omit<DoctorRow, 'signatureImage' | 'signatureUpdatedAt' | 'performanceMetrics'>;

export type DoctorNoteJson = {
  _id: string;
  note: string;
  createdBy: { _id: string; name: string } | null;
  createdAt: Date;
  isImportant: boolean;
};

export type DoctorJson = Omit<ProfileRow, 'id' | 'specializationId'> & {
  _id: string;
  specializationId: { _id: string; name: string; description: string | null; category: string | null } | null;
  internalNotes?: DoctorNoteJson[];
};

function toJson<R extends { id: string; specializationId: string | null; specialty: DoctorJson['specializationId'] }>(row: R) {
  const { id, specializationId: _s, specialty, ...rest } = row;
  return { _id: id, ...rest, specializationId: specialty };
}

const scope = (tenantId: string, id: string) => and(eq(doctors.tenantId, tenantId), eq(doctors.id, id));

// ── Reading ──────────────────────────────────────────────────────────────────────────────

/** The clinic's doctors, newest first, for /api/doctors (no time off, notes or metrics). */
export async function listDoctors(tenantId: string, db: DbOrTx = getDb()): Promise<Omit<DoctorJson, 'availabilityOverrides'>[]> {
  const { availabilityOverrides: _o, ...columns } = profileColumns;
  const rows = await db
    .select({ ...columns, specialty: specialtyJson })
    .from(doctors)
    .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
    .where(eq(doctors.tenantId, tenantId))
    .orderBy(desc(doctors.createdAt), desc(doctors.id));
  return rows.map(toJson);
}

/** One doctor of this clinic, with its specialty; `withNotes` adds the internal notes. */
export async function getDoctor(
  tenantId: string,
  id: string,
  options: { withNotes?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<DoctorJson | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({ ...profileColumns, specialty: specialtyJson })
    .from(doctors)
    .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
    .where(scope(tenantId, id))
    .limit(1);
  if (!row) return null;
  const json: DoctorJson = toJson(row);
  if (options.withNotes) json.internalNotes = await listDoctorNotes(id, db);
  return json;
}

/** The stored row (no signature image), for before/after comparisons. */
export async function getDoctorRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<ProfileRow | null> {
  if (!isHexId(id)) return null;
  const [row] = await db.select(profileColumns).from(doctors).where(scope(tenantId, id)).limit(1);
  return row ?? null;
}

export async function doctorExists(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(id)) return false;
  const [row] = await db.select({ id: doctors.id }).from(doctors).where(scope(tenantId, id)).limit(1);
  return !!row;
}

export type DoctorSummary = {
  id: string;
  title: string | null;
  firstName: string;
  lastName: string;
  department: string | null;
  status: DoctorStatus;
  specialization: string | null;
};

/**
 * Doctors for a roster or a report, by last then first name: each with its specialty's name and,
 * with `withHours`, the weekly hours and time off.
 */
export async function listDoctorSummaries(
  tenantId: string,
  options: { statuses?: DoctorStatus[]; withHours?: boolean; limit?: number } = {},
  db: DbOrTx = getDb()
): Promise<(DoctorSummary & { schedule?: WeeklyScheduleEntry[]; availabilityOverrides?: AvailabilityOverride[] })[]> {
  const conds: SQL[] = [eq(doctors.tenantId, tenantId)];
  if (options.statuses?.length) conds.push(inArray(doctors.status, options.statuses));
  const query = db
    .select({
      id: doctors.id,
      title: doctors.title,
      firstName: doctors.firstName,
      lastName: doctors.lastName,
      department: doctors.department,
      status: doctors.status,
      specialization: specializations.name,
      ...(options.withHours ? { schedule: doctors.schedule, availabilityOverrides: doctors.availabilityOverrides } : {}),
    })
    .from(doctors)
    .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
    .where(and(...conds))
    .orderBy(asc(doctors.lastName), asc(doctors.firstName), asc(doctors.id));
  return options.limit ? query.limit(options.limit) : query;
}

/** Doctors counted against the plan: the active ones. */
export async function countActiveDoctors(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(doctors)
    .where(and(eq(doctors.tenantId, tenantId), eq(doctors.status, 'active')));
  return row?.n ?? 0;
}

/** The doctor profile linked to this login, if any. */
export async function myDoctorProfileId(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<string | null> {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select({ id: users.doctorProfileId })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.id, userId)))
    .limit(1);
  return row?.id ?? null;
}

/** The logins linked to these doctor profiles: login id → doctor id. */
export async function doctorLogins(tenantId: string, doctorIds: string[], db: DbOrTx = getDb()): Promise<Map<string, string>> {
  const ids = doctorIds.filter(isHexId);
  if (!ids.length) return new Map();
  const rows = await db
    .select({ id: users.id, doctorId: users.doctorProfileId })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), inArray(users.doctorProfileId, ids)));
  return new Map(rows.map((r) => [r.id, r.doctorId!]));
}

/** The login linked to a doctor, with its role's name. */
export async function findDoctorLogin(
  tenantId: string,
  doctorId: string,
  db: DbOrTx = getDb()
): Promise<{ id: string; roleName: string | null } | null> {
  if (!isHexId(doctorId)) return null;
  const [row] = await db
    .select({ id: users.id, roleName: roles.name })
    .from(users)
    .leftJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(users.tenantId, tenantId), eq(users.doctorProfileId, doctorId)))
    .limit(1);
  return row ?? null;
}

// ── Writing ──────────────────────────────────────────────────────────────────────────────

export type DoctorValues = Partial<
  Pick<
    typeof doctors.$inferInsert,
    | 'firstName' | 'lastName' | 'email' | 'phone' | 'specializationId' | 'licenseNumber' | 'ptr' | 'philhealthPan'
    | 's2Number' | 'title' | 'qualifications' | 'bio' | 'department' | 'status' | 'schedule' | 'availabilityOverrides'
  >
>;

/** Mongoose trimmed and lowercased the email; the API schema trims the rest. */
const clean = <T extends DoctorValues>(v: T): T => (v.email !== undefined ? { ...v, email: v.email.trim().toLowerCase() } : v);

/**
 * Add a doctor and their login account (role "doctor") in one transaction, then email the
 * set-password invite. Throws on a duplicate email or licence number (23505).
 */
export async function createDoctor(
  tenantId: string,
  values: DoctorValues & { firstName: string; lastName: string; email: string },
  options: { preset?: PresetPassword } = {},
  db: DbOrTx = getDb()
): Promise<{ doctor: DoctorJson } & ProfileAccountResult> {
  const result = await db.transaction(async (tx) => {
    const id = newId();
    const [row] = await tx
      .insert(doctors)
      .values({ ...clean(values), id, tenantId })
      .returning({ id: doctors.id, firstName: doctors.firstName, lastName: doctors.lastName, email: doctors.email, status: doctors.status });
    const account = await ensureProfileAccount(tx, {
      tenantId,
      profileKey: 'doctorProfile',
      roleName: 'doctor',
      profile: row,
      preset: options.preset,
    });
    return { doctor: (await getDoctor(tenantId, id, {}, tx))!, ...account };
  });
  sendAccountInvite(tenantId, result);
  const { inviteToken: _t, ...rest } = result;
  return rest;
}

/** Set profile fields. Returns the updated doctor (with specialty), or null when not found. */
export async function updateDoctor(tenantId: string, id: string, set: DoctorValues, db: DbOrTx = getDb()): Promise<DoctorJson | null> {
  if (!isHexId(id)) return null;
  if (Object.keys(set).length) {
    const [row] = await db.update(doctors).set(clean(set)).where(scope(tenantId, id)).returning({ id: doctors.id });
    if (!row) return null;
  }
  return getDoctor(tenantId, id, {}, db);
}

/**
 * Remove a doctor. The login linked to it is deleted (`login.action: 'remove'`) or kept and
 * unlinked (`'unlink'`); the caller decides. A login still referenced elsewhere (it wrote a note,
 * uploaded a file) can't be deleted under the foreign keys, so it is closed instead: unlinked
 * and set inactive. Returns what happened to the login.
 *
 * A doctor still referenced by clinical records fails with a foreign-key error (23503); the
 * caller checked for those first.
 */
export async function deleteDoctor(
  tenantId: string,
  id: string,
  login: { userId: string; action: 'remove' | 'unlink' } | null,
  db: DbOrTx = getDb()
): Promise<'none' | 'removed' | 'closed' | 'unlinked'> {
  return db.transaction(async (tx) => {
    const own = login ? and(eq(users.tenantId, tenantId), eq(users.id, login.userId)) : undefined;
    // The login points at the profile (FK), so it lets go first.
    if (own) await tx.update(users).set({ doctorProfileId: null }).where(own);
    await tx.delete(doctors).where(scope(tenantId, id));
    if (!login || !own) return 'none';
    if (login.action === 'unlink') return 'unlinked';
    try {
      await tx.transaction(async (sp) => {
        await sp.delete(users).where(own);
      });
      return 'removed';
    } catch (error) {
      if (pgError(error)?.code !== FOREIGN_KEY_VIOLATION) throw error;
      await tx.update(users).set({ status: 'inactive' }).where(own);
      return 'closed';
    }
  });
}

export async function setDoctorPerformanceMetrics(
  tenantId: string,
  id: string,
  metrics: Omit<DoctorPerformanceMetrics, 'lastUpdated' | 'averageRating'>,
  db: DbOrTx = getDb()
): Promise<void> {
  // Mongo $set the counts by path, so a stored averageRating survived.
  await db
    .update(doctors)
    .set({
      performanceMetrics: sql`coalesce(${doctors.performanceMetrics}, '{}'::jsonb) || ${JSON.stringify({ ...metrics, lastUpdated: new Date().toISOString() })}::jsonb`,
    })
    .where(scope(tenantId, id));
}

// ── Internal notes ───────────────────────────────────────────────────────────────────────

export async function listDoctorNotes(doctorId: string, db: DbOrTx = getDb()): Promise<DoctorNoteJson[]> {
  const rows = await db
    .select({
      id: doctorInternalNotes.id,
      note: doctorInternalNotes.note,
      createdAt: doctorInternalNotes.createdAt,
      isImportant: doctorInternalNotes.isImportant,
      authorId: users.id,
      authorName: users.name,
    })
    .from(doctorInternalNotes)
    .leftJoin(users, eq(users.id, doctorInternalNotes.createdById))
    .where(eq(doctorInternalNotes.doctorId, doctorId))
    .orderBy(asc(doctorInternalNotes.position), asc(doctorInternalNotes.id));
  return rows.map((r) => ({
    _id: r.id,
    note: r.note,
    createdBy: r.authorId ? { _id: r.authorId, name: r.authorName! } : null,
    createdAt: r.createdAt,
    isImportant: r.isImportant,
  }));
}

/** Append a note. Returns the doctor's name fields and all notes, or null when not found. */
export async function addDoctorNote(
  tenantId: string,
  doctorId: string,
  note: { note: string; createdById: string; isImportant: boolean },
  db: DbOrTx = getDb()
): Promise<{ doctor: Pick<DoctorRow, 'id' | 'title' | 'firstName' | 'lastName'>; notes: DoctorNoteJson[] } | null> {
  if (!isHexId(doctorId)) return null;
  return db.transaction(async (tx) => {
    // Locks the doctor row, so two notes added at once get different positions.
    const [doctor] = await tx
      .select({ id: doctors.id, title: doctors.title, firstName: doctors.firstName, lastName: doctors.lastName })
      .from(doctors)
      .where(scope(tenantId, doctorId))
      .for('update');
    if (!doctor) return null;
    await tx.insert(doctorInternalNotes).values({
      id: newId(),
      doctorId,
      position: sql`(select coalesce(max(${doctorInternalNotes.position}) + 1, 0) from ${doctorInternalNotes} where ${doctorInternalNotes.doctorId} = ${doctorId})`,
      note: note.note,
      createdById: isHexId(note.createdById) ? note.createdById : null,
      isImportant: note.isImportant,
    });
    return { doctor, notes: await listDoctorNotes(doctorId, tx) };
  });
}

/**
 * Remove a note by its id, or (older callers) by its place in the list. Returns 'doctor' or
 * 'note' when that is not found, else the doctor's name fields and the remaining notes.
 */
export async function removeDoctorNote(
  tenantId: string,
  doctorId: string,
  which: { noteId: string } | { index: number },
  db: DbOrTx = getDb()
): Promise<'doctor' | 'note' | { doctor: Pick<DoctorRow, 'id' | 'title' | 'firstName' | 'lastName'>; notes: DoctorNoteJson[] }> {
  if (!isHexId(doctorId)) return 'doctor';
  return db.transaction(async (tx) => {
    const [doctor] = await tx
      .select({ id: doctors.id, title: doctors.title, firstName: doctors.firstName, lastName: doctors.lastName })
      .from(doctors)
      .where(scope(tenantId, doctorId))
      .for('update');
    if (!doctor) return 'doctor' as const;
    let noteId: string | undefined;
    if ('noteId' in which) {
      noteId = isHexId(which.noteId) ? which.noteId : undefined;
    } else {
      const [row] = await tx
        .select({ id: doctorInternalNotes.id })
        .from(doctorInternalNotes)
        .where(eq(doctorInternalNotes.doctorId, doctorId))
        .orderBy(asc(doctorInternalNotes.position), asc(doctorInternalNotes.id))
        .offset(which.index)
        .limit(1);
      noteId = row?.id;
    }
    if (!noteId) return 'note' as const;
    const removed = await tx
      .delete(doctorInternalNotes)
      .where(and(eq(doctorInternalNotes.doctorId, doctorId), eq(doctorInternalNotes.id, noteId)))
      .returning({ id: doctorInternalNotes.id });
    if (!removed.length) return 'note' as const;
    return { doctor, notes: await listDoctorNotes(doctorId, tx) };
  });
}

// ── Hours ────────────────────────────────────────────────────────────────────────────────

export async function getDoctorHours(
  tenantId: string,
  id: string,
  db: DbOrTx = getDb()
): Promise<Pick<DoctorRow, 'id' | 'title' | 'firstName' | 'lastName' | 'status' | 'schedule' | 'availabilityOverrides'> | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({
      id: doctors.id,
      title: doctors.title,
      firstName: doctors.firstName,
      lastName: doctors.lastName,
      status: doctors.status,
      schedule: doctors.schedule,
      availabilityOverrides: doctors.availabilityOverrides,
    })
    .from(doctors)
    .where(scope(tenantId, id))
    .limit(1);
  return row ?? null;
}

// ── Signature ────────────────────────────────────────────────────────────────────────────

export async function getDoctorSignature(doctorId: string, db: DbOrTx = getDb()): Promise<{ image: string | null; updatedAt: Date | null } | null> {
  if (!isHexId(doctorId)) return null;
  const [row] = await db
    .select({ image: doctors.signatureImage, updatedAt: doctors.signatureUpdatedAt })
    .from(doctors)
    .where(eq(doctors.id, doctorId))
    .limit(1);
  return row ?? null;
}

/** Save (image) or remove (null) the doctor's stored signature. */
export async function setDoctorSignature(doctorId: string, image: string | null, db: DbOrTx = getDb()): Promise<Date | null> {
  const updatedAt = image ? new Date() : null;
  await db.update(doctors).set({ signatureImage: image, signatureUpdatedAt: updatedAt }).where(eq(doctors.id, doctorId));
  return updatedAt;
}

export type SignerDoctorRow = Pick<DoctorRow, 'id' | 'title' | 'firstName' | 'lastName' | 'licenseNumber' | 'ptr' | 'ptrNumber' | 's2Number' | 'signatureImage'>;

const signerColumns = {
  id: doctors.id,
  title: doctors.title,
  firstName: doctors.firstName,
  lastName: doctors.lastName,
  licenseNumber: doctors.licenseNumber,
  ptr: doctors.ptr,
  ptrNumber: doctors.ptrNumber,
  s2Number: doctors.s2Number,
  signatureImage: doctors.signatureImage,
};

/** A doctor's credentials and stored signature, for printing under a document. */
export async function getSignerDoctor(tenantId: string, doctorId: string, db: DbOrTx = getDb()): Promise<SignerDoctorRow | null> {
  if (!isHexId(doctorId)) return null;
  const [row] = await db.select(signerColumns).from(doctors).where(scope(tenantId, doctorId)).limit(1);
  return row ?? null;
}

/**
 * A login's name and, when it is linked to a doctor of this clinic, that doctor's credentials.
 * Null when the login does not exist.
 */
export async function getSignerByUser(
  tenantId: string,
  userId: string,
  db: DbOrTx = getDb()
): Promise<{ name: string; doctor: SignerDoctorRow | null } | null> {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select({ name: users.name, doctorId: users.doctorProfileId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return null;
  return { name: row.name, doctor: row.doctorId ? await getSignerDoctor(tenantId, row.doctorId, db) : null };
}

/**
 * The doctor behind a calendar feed link: their name and clinic, and their login's session
 * version and status (the feed token is bound to them). Null when either is missing.
 */
export async function calendarFeedOwner(
  doctorId: string,
  db: DbOrTx = getDb()
): Promise<{ firstName: string; lastName: string; tenantId: string; sessionVersion: number; userStatus: string } | null> {
  const id = doctorId.toLowerCase();
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({
      firstName: doctors.firstName,
      lastName: doctors.lastName,
      tenantId: doctors.tenantId,
      sessionVersion: users.sessionVersion,
      userStatus: users.status,
    })
    .from(doctors)
    .innerJoin(users, eq(users.doctorProfileId, doctors.id))
    .where(eq(doctors.id, id))
    .orderBy(asc(users.id))
    .limit(1);
  return row?.tenantId ? { ...row, tenantId: row.tenantId, sessionVersion: row.sessionVersion ?? 0 } : null;
}
