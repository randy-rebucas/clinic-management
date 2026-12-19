import 'server-only';

import { and, asc, count, desc, eq, ilike, inArray, isNull, lte, gt, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { formatCode, nextSequence } from '@/lib/db/counters';
import { isHexId, newId } from '@/lib/db/ids';
import { likeText } from '@/lib/db/search';
import { appointments, doctors, patients, patientTenants, referrals, specializations, visits } from '@/lib/db/schema';
import { WAIT_BUCKETS, type ReferralDirection, type ReferralStatus } from '@/lib/referrals';

/**
 * Referrals (`referrals`). Replaces models/Referral. Reads come back in the Mongo lean shape the
 * screens, the audit trail and the seal hashes use: `_id`, `patient`, `referringDoctor`,
 * `receivingDoctor`, `referringPatient`, `visit`, `appointment`, `referringContact` and
 * `feedback`, with linked records filled in when they belong to the clinic (null when they don't).
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);
const hexes = (ids: readonly unknown[]) => [...new Set(ids.map(hex).filter((id): id is string => !!id))];

export type ReferralRow = typeof referrals.$inferSelect;
type ReferralInsert = typeof referrals.$inferInsert;
type Doc = Record<string, any>;

// ---------------------------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------------------------

/** The stored fields under their Mongo names, links as id strings, empty fields left out. */
export function referralFields(r: ReferralRow): Doc {
  const doc: Doc = {
    _id: r.id,
    tenantId: r.tenantId,
    referralCode: r.referralCode,
    type: r.type,
    referringDoctor: r.referringDoctorId,
    referringPatient: r.referringPatientId,
    referringClinic: r.referringClinic,
    referringContact:
      r.referringContactName || r.referringContactPhone || r.referringContactEmail
        ? Object.fromEntries(
            Object.entries({ name: r.referringContactName, phone: r.referringContactPhone, email: r.referringContactEmail }).filter(([, v]) => v != null)
          )
        : null,
    receivingDoctor: r.receivingDoctorId,
    receivingClinic: r.receivingClinic,
    patient: r.patientId,
    reason: r.reason,
    urgency: r.urgency,
    specialty: r.specialty,
    notes: r.notes,
    chiefComplaint: r.chiefComplaint,
    diagnosis: r.diagnosis,
    relevantHistory: r.relevantHistory,
    medications: r.medications ?? [],
    attachments: r.attachments ?? [],
    status: r.status,
    referredDate: r.referredDate,
    acceptedDate: r.acceptedDate,
    completedDate: r.completedDate,
    declinedDate: r.declinedDate,
    declinedReason: r.declinedReason,
    visit: r.visitId,
    appointment: r.appointmentId,
    followUpRequired: r.followUpRequired,
    followUpDate: r.followUpDate,
    followUpNotes: r.followUpNotes,
    followUpReminderSentAt: r.followUpReminderSentAt,
    escalationSentAt: r.escalationSentAt,
    feedback:
      r.feedbackRating != null || r.feedbackComments || r.feedbackSubmittedAt
        ? { rating: r.feedbackRating ?? undefined, comments: r.feedbackComments ?? undefined, submittedAt: r.feedbackSubmittedAt ?? undefined }
        : null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
  for (const k of Object.keys(doc)) if (doc[k] === null || doc[k] === undefined) delete doc[k];
  return doc;
}

const LIST_KEYS = [
  '_id',
  'referralCode',
  'type',
  'patient',
  'referringDoctor',
  'referringPatient',
  'referringClinic',
  'referringContact',
  'receivingDoctor',
  'receivingClinic',
  'reason',
  'urgency',
  'specialty',
  'status',
  'referredDate',
  'acceptedDate',
  'completedDate',
  'declinedDate',
  'followUpRequired',
  'followUpDate',
] as const;

export interface PopulateOptions {
  /** Patient fields beyond name and code. */
  patientExtra?: ('phone' | 'dateOfBirth' | 'sex' | 'allergies')[];
  /** Doctor fields for the letter. */
  doctorCredentials?: boolean;
  visit?: boolean;
  appointment?: 'short' | 'full' | false;
}

/** Fill in the linked records that belong to the clinic; a link to anything else reads null. */
async function populate(tenantId: string, rows: ReferralRow[], opts: PopulateOptions, db: DbOrTx): Promise<Doc[]> {
  const tid = hex(tenantId)!;
  const doctorIds = hexes(rows.flatMap((r) => [r.referringDoctorId, r.receivingDoctorId]));
  const patientIds = hexes(rows.flatMap((r) => [r.patientId, r.referringPatientId]));
  const visitIds = opts.visit ? hexes(rows.map((r) => r.visitId)) : [];
  const apptIds = opts.appointment ? hexes(rows.map((r) => r.appointmentId)) : [];
  const [docRows, patRows, visitRows, apptRows] = await Promise.all([
    doctorIds.length
      ? db
          .select({
            id: doctors.id,
            firstName: doctors.firstName,
            lastName: doctors.lastName,
            title: doctors.title,
            licenseNumber: doctors.licenseNumber,
            ptrNumber: doctors.ptrNumber,
            ptr: doctors.ptr,
            specId: specializations.id,
            specName: specializations.name,
          })
          .from(doctors)
          .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
          .where(and(eq(doctors.tenantId, tid), inArray(doctors.id, doctorIds)))
      : [],
    patientIds.length
      ? db
          .select({
            id: patients.id,
            firstName: patients.firstName,
            lastName: patients.lastName,
            patientCode: patients.patientCode,
            phone: patients.phone,
            dateOfBirth: patients.dateOfBirth,
            sex: patients.sex,
            allergies: patients.allergies,
          })
          .from(patients)
          .where(
            and(
              inArray(patients.id, patientIds),
              sql`exists (select 1 from ${patientTenants} pt where pt.patient_id = ${sql.raw('"patients"."id"')} and pt.tenant_id = ${tid})`
            )
          )
      : [],
    visitIds.length
      ? db.select({ _id: visits.id, visitCode: visits.visitCode, date: visits.date }).from(visits).where(and(eq(visits.tenantId, tid), inArray(visits.id, visitIds)))
      : [],
    apptIds.length
      ? db
          .select({
            _id: appointments.id,
            appointmentCode: appointments.appointmentCode,
            appointmentDate: appointments.appointmentDate,
            appointmentTime: appointments.appointmentTime,
            status: appointments.status,
          })
          .from(appointments)
          .where(and(eq(appointments.tenantId, tid), inArray(appointments.id, apptIds)))
      : [],
  ]);

  const doctorMap = new Map(
    docRows.map((d) => [
      d.id,
      {
        _id: d.id,
        firstName: d.firstName,
        lastName: d.lastName,
        ...(d.title ? { title: d.title } : {}),
        ...(opts.doctorCredentials ? { licenseNumber: d.licenseNumber, ptrNumber: d.ptrNumber, ptr: d.ptr } : {}),
        specializationId: d.specId ? { _id: d.specId, name: d.specName } : null,
      },
    ])
  );
  const patientDoc = (p: (typeof patRows)[number], extra: boolean) => {
    const out: Doc = { _id: p.id, firstName: p.firstName, lastName: p.lastName, patientCode: p.patientCode };
    if (extra) for (const k of opts.patientExtra ?? []) out[k] = p[k];
    return out;
  };
  const patientMap = new Map(patRows.map((p) => [p.id, p]));
  const visitMap = new Map(visitRows.map((v) => [v._id, v]));
  const apptMap = new Map(
    apptRows.map((a) => [a._id, opts.appointment === 'full' ? a : { _id: a._id, appointmentCode: a.appointmentCode, appointmentDate: a.appointmentDate }])
  );
  const link = <T>(id: string | null, map: Map<string, T>) => (id ? map.get(id) ?? null : undefined);

  return rows.map((r) => {
    const doc = referralFields(r);
    const set = (key: string, value: unknown) => {
      if (value !== undefined) doc[key] = value;
    };
    set('referringDoctor', link(r.referringDoctorId, doctorMap));
    set('receivingDoctor', link(r.receivingDoctorId, doctorMap));
    const p = link(r.patientId, patientMap);
    set('patient', p ? patientDoc(p, true) : p);
    const rp = link(r.referringPatientId, patientMap);
    set('referringPatient', rp ? patientDoc(rp, false) : rp);
    if (opts.visit) set('visit', link(r.visitId, visitMap));
    if (opts.appointment) set('appointment', link(r.appointmentId, apptMap));
    return doc;
  });
}

// ---------------------------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------------------------

type TextCol = typeof referrals.receivingClinic | typeof referrals.referringClinic | typeof referrals.referringContactName;
const blank = (col: TextCol) => sql`coalesce(${col}, '') = ''`;
const present = (col: TextCol) => sql`coalesce(${col}, '') <> ''`;

/** SQL matching `directionOf` (lib/referrals); keep the two in step. */
export function directionWhere(direction: string): SQL | null {
  switch (direction as ReferralDirection) {
    case 'internal':
      return eq(referrals.type, 'doctor_to_doctor');
    case 'patient':
      return eq(referrals.type, 'patient_to_patient');
    case 'out':
      return sql`${referrals.type} = 'external' and (${referrals.referringDoctorId} is not null or (${present(referrals.receivingClinic)} and ${blank(referrals.referringClinic)} and ${blank(referrals.referringContactName)}))`;
    case 'in':
      return sql`${referrals.type} = 'external' and ${referrals.referringDoctorId} is null and (${blank(referrals.receivingClinic)} or ${present(referrals.referringClinic)} or ${present(referrals.referringContactName)})`;
    default:
      return null;
  }
}

/** referredDate window for a days-waiting bucket, counted back from `now` in whole days. */
export function waitWhere(key: string, now: Date = new Date()): SQL | null {
  const b = WAIT_BUCKETS.find((x) => x.key === key);
  if (!b) return null;
  const day = 86_400_000;
  return and(
    lte(referrals.referredDate, new Date(now.getTime() - b.min * day)),
    b.max !== null ? gt(referrals.referredDate, new Date(now.getTime() - (b.max + 1) * day)) : undefined
  )!;
}

export interface ReferralFilters {
  referringDoctor?: string;
  receivingDoctor?: string;
  patient?: string;
  /** The signed-in doctor's profile: referrals they send or receive. */
  mine?: string;
  /** Waiting for this doctor's answer. */
  toMe?: string;
  status?: ReferralStatus | 'open';
  type?: ReferralRow['type'];
  direction?: string;
  urgency?: ReferralRow['urgency'] | 'high';
  waiting?: string;
  /** "d:<doctor id>" or "c:<clinic name>", a destination from the insights. */
  to?: string;
  search?: string;
}

/** Null when a filter can match nothing (a malformed id). */
function filterWhere(tenantId: string, f: ReferralFilters): SQL | null {
  const tid = hex(tenantId);
  if (!tid) return null;
  const conds: (SQL | undefined)[] = [eq(referrals.tenantId, tid)];
  for (const [col, value] of [
    [referrals.referringDoctorId, f.referringDoctor],
    [referrals.receivingDoctorId, f.receivingDoctor],
    [referrals.patientId, f.patient],
  ] as const) {
    if (value === undefined) continue;
    const id = hex(value);
    if (!id) return null;
    conds.push(eq(col, id));
  }
  if (f.toMe) conds.push(eq(referrals.receivingDoctorId, f.toMe), eq(referrals.status, 'pending'));
  else if (f.mine) conds.push(or(eq(referrals.referringDoctorId, f.mine), eq(referrals.receivingDoctorId, f.mine)));
  if (f.status === 'open') conds.push(inArray(referrals.status, ['pending', 'accepted']));
  else if (f.status) conds.push(eq(referrals.status, f.status));
  if (f.type) conds.push(eq(referrals.type, f.type));
  if (f.direction) conds.push(directionWhere(f.direction) ?? undefined);
  if (f.urgency === 'high') conds.push(inArray(referrals.urgency, ['urgent', 'stat']));
  else if (f.urgency) conds.push(eq(referrals.urgency, f.urgency));
  if (f.waiting) {
    const w = waitWhere(f.waiting);
    if (w) conds.push(eq(referrals.status, 'pending'), w);
  }
  const to = (f.to ?? '').slice(0, 220);
  if (to.startsWith('d:')) {
    const id = hex(to.slice(2));
    if (!id) return null;
    conds.push(eq(referrals.receivingDoctorId, id));
  } else if (to.startsWith('c:') && to.length > 2) {
    conds.push(isNull(referrals.receivingDoctorId), sql`lower(trim(${referrals.receivingClinic})) = lower(${to.slice(2).trim()})`);
  }
  const search = (f.search ?? '').trim().slice(0, 100);
  if (search) {
    // Code, reason, specialty, the outside clinic or contact, or a patient / doctor of this clinic by name.
    const p = likeText(search);
    const words = search.split(/\s+/).filter(Boolean).map(likeText);
    const name = (first: SQL, last: SQL) =>
      words.length > 1 ? and(...words.map((w) => sql`(${first} ilike ${w} or ${last} ilike ${w})`))! : sql`(${first} ilike ${p} or ${last} ilike ${p})`;
    // Qualified: a bare column inside the subquery would bind to patient_tenants.patient_id.
    const patientMatch = (col: 'patient_id' | 'referring_patient_id') =>
      sql`exists (select 1 from patients p join patient_tenants pt on pt.patient_id = p.id and pt.tenant_id = ${tid}
          where p.id = ${sql.raw(`"referrals"."${col}"`)} and (p.patient_code ilike ${p} or p.phone ilike ${p} or ${name(sql`p.first_name`, sql`p.last_name`)}))`;
    const doctorMatch = (col: 'referring_doctor_id' | 'receiving_doctor_id') =>
      sql`exists (select 1 from doctors d where d.id = ${sql.raw(`"referrals"."${col}"`)} and d.tenant_id = ${tid} and ${name(sql`d.first_name`, sql`d.last_name`)})`;
    conds.push(
      or(
        ilike(referrals.referralCode, p),
        ilike(referrals.reason, p),
        ilike(referrals.specialty, p),
        ilike(referrals.receivingClinic, p),
        ilike(referrals.referringClinic, p),
        ilike(referrals.referringContactName, p),
        patientMatch('patient_id'),
        patientMatch('referring_patient_id'),
        doctorMatch('referring_doctor_id'),
        doctorMatch('receiving_doctor_id')
      )
    );
  }
  return and(...conds)!;
}

/**
 * Referrals matching the filters, newest referred first, with their parties. `list` keeps the
 * list's fields only; otherwise every field except who left the feedback.
 */
export async function listReferrals(
  tenantId: string,
  filters: ReferralFilters,
  opts: { offset: number; limit: number; list: boolean; withTotal?: boolean },
  db: DbOrTx = getDb()
): Promise<{ rows: Doc[]; total: number }> {
  const where = filterWhere(tenantId, filters);
  if (!where) return { rows: [], total: 0 };
  const [rows, total] = await Promise.all([
    db
      .select()
      .from(referrals)
      .where(where)
      .orderBy(desc(referrals.referredDate), desc(referrals.id))
      .offset(opts.offset)
      .limit(opts.limit),
    opts.withTotal ? db.select({ n: count() }).from(referrals).where(where).then(([r]) => r.n) : Promise.resolve(0),
  ]);
  const docs = await populate(tenantId, rows, { visit: !opts.list, appointment: opts.list ? false : 'short' }, db);
  const shaped = opts.list ? docs.map((d) => Object.fromEntries(LIST_KEYS.filter((k) => k in d).map((k) => [k, d[k]]))) : docs;
  return { rows: shaped, total };
}

// ---------------------------------------------------------------------------------------------
// One referral
// ---------------------------------------------------------------------------------------------

export async function getReferralRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<ReferralRow | null> {
  const tid = hex(tenantId);
  const rid = hex(id);
  if (!tid || !rid) return null;
  const [row] = await db.select().from(referrals).where(and(eq(referrals.tenantId, tid), eq(referrals.id, rid))).limit(1);
  return row ?? null;
}

/** The referral with its parties, visit and appointment, for the detail screen. */
export async function getReferralDetail(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  const row = await getReferralRow(tenantId, id, db);
  if (!row) return null;
  const [doc] = await populate(tenantId, [row], { patientExtra: ['phone', 'dateOfBirth'], visit: true, appointment: 'full' }, db);
  return doc;
}

/** The referral as the letter (and its seal) read it: patient details and both doctors. */
export async function getReferralForLetter(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  const row = await getReferralRow(tenantId, id, db);
  if (!row) return null;
  const [doc] = await populate(tenantId, [row], { patientExtra: ['phone', 'dateOfBirth', 'sex', 'allergies'], doctorCredentials: true }, db);
  return doc;
}

/** Which clinic and patient a referral belongs to (patient app letter links). */
export async function referralOwner(id: string, db: DbOrTx = getDb()): Promise<{ tenantId: string | null; patientId: string } | null> {
  const rid = hex(id);
  if (!rid) return null;
  const [row] = await db.select({ tenantId: referrals.tenantId, patientId: referrals.patientId }).from(referrals).where(eq(referrals.id, rid)).limit(1);
  return row ?? null;
}

/** The patient's first booking with the doctor from `since`, not cancelled. */
export async function firstBookingSince(tenantId: string, patientId: string, doctorId: string, since: Date, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({
      _id: appointments.id,
      appointmentCode: appointments.appointmentCode,
      appointmentDate: appointments.appointmentDate,
      appointmentTime: appointments.appointmentTime,
      status: appointments.status,
    })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, hex(tenantId)!),
        eq(appointments.patientId, hex(patientId)!),
        eq(appointments.doctorId, hex(doctorId)!),
        sql`${appointments.appointmentDate} >= ${since.toISOString()}::timestamptz`,
        ne(appointments.status, 'cancelled')
      )
    )
    .orderBy(asc(appointments.appointmentDate), asc(appointments.appointmentTime))
    .limit(1);
  return row ?? null;
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

/** Mongo field names (as lib/referral-helpers writes them) to columns. */
const COLUMN: Record<string, keyof ReferralInsert> = {
  type: 'type',
  reason: 'reason',
  urgency: 'urgency',
  referringDoctor: 'referringDoctorId',
  referringPatient: 'referringPatientId',
  referringClinic: 'referringClinic',
  receivingDoctor: 'receivingDoctorId',
  receivingClinic: 'receivingClinic',
  specialty: 'specialty',
  notes: 'notes',
  chiefComplaint: 'chiefComplaint',
  diagnosis: 'diagnosis',
  relevantHistory: 'relevantHistory',
  medications: 'medications',
  visit: 'visitId',
  appointment: 'appointmentId',
  followUpRequired: 'followUpRequired',
  followUpDate: 'followUpDate',
  followUpNotes: 'followUpNotes',
  followUpReminderSentAt: 'followUpReminderSentAt',
  status: 'status',
  acceptedDate: 'acceptedDate',
  completedDate: 'completedDate',
  declinedDate: 'declinedDate',
  declinedReason: 'declinedReason',
};

/** A `$set`/`$unset` pair in Mongo field names as column values (unset = null). */
export function referralColumns(set: Record<string, unknown>, unset: string[] = []): Partial<ReferralInsert> {
  const out: Record<string, unknown> = {};
  for (const key of unset) {
    if (key === 'referringContact') Object.assign(out, { referringContactName: null, referringContactPhone: null, referringContactEmail: null });
    else if (COLUMN[key]) out[COLUMN[key]] = key === 'followUpRequired' ? false : null;
  }
  for (const [key, value] of Object.entries(set)) {
    if (key === 'referringContact') {
      const c = (value ?? {}) as { name?: string; phone?: string; email?: string };
      Object.assign(out, { referringContactName: c.name ?? null, referringContactPhone: c.phone ?? null, referringContactEmail: c.email ?? null });
    } else if (COLUMN[key]) {
      const col = COLUMN[key];
      out[col] = col.endsWith('Id') ? hex(value) : value;
    }
  }
  return out as Partial<ReferralInsert>;
}

/** Next REF-xxxxxx code of a clinic, seeded from the highest code on file. */
async function nextReferralCode(tenantId: string, db: DbOrTx): Promise<string> {
  const seq = await nextSequence(
    tenantId,
    'referral',
    async () => {
      const [row] = await db
        .select({ max: sql<number | null>`max(substring(${referrals.referralCode} from 5)::int)` })
        .from(referrals)
        .where(and(eq(referrals.tenantId, tenantId), sql`${referrals.referralCode} ~ '^REF-[0-9]+$'`));
      return Number(row?.max ?? 0);
    },
    db
  );
  return formatCode('REF', seq);
}

/** A new referral, waiting for a reply, with the next code. */
export async function createReferral(tenantId: string, patientId: string, set: Record<string, unknown>, db: DbOrTx = getDb()): Promise<ReferralRow> {
  const tid = hex(tenantId)!;
  const now = new Date();
  const [row] = await db
    .insert(referrals)
    .values({
      ...(referralColumns(set) as ReferralInsert),
      id: newId(),
      tenantId: tid,
      patientId: hex(patientId)!,
      status: 'pending',
      referralCode: await nextReferralCode(tid, db),
      referredDate: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return row;
}

/** Apply the change only while the referral still has `expectedStatus`; null when it moved on. */
export async function updateReferral(
  tenantId: string,
  id: string,
  expectedStatus: ReferralStatus,
  values: Partial<ReferralInsert>,
  db: DbOrTx = getDb()
): Promise<ReferralRow | null> {
  const [row] = await db
    .update(referrals)
    .set({ ...values, updatedAt: new Date() })
    .where(and(eq(referrals.tenantId, hex(tenantId)!), eq(referrals.id, hex(id)!), eq(referrals.status, expectedStatus)))
    .returning();
  return row ?? null;
}

// ---------------------------------------------------------------------------------------------
// Linked records and names
// ---------------------------------------------------------------------------------------------

export type ReferralRefKind = 'patient' | 'referringPatient' | 'referringDoctor' | 'receivingDoctor' | 'visit' | 'appointment';

/** Whether a linked record exists in the clinic (a visit also of `patientId`, when given). */
export async function referralRefExists(tenantId: string, kind: ReferralRefKind, id: string, patientId?: string, db: DbOrTx = getDb()): Promise<boolean> {
  const tid = hex(tenantId);
  const rid = hex(id);
  if (!tid || !rid) return false;
  let rows: unknown[];
  switch (kind) {
    case 'patient':
    case 'referringPatient':
      rows = await db
        .select({ one: patientTenants.patientId })
        .from(patientTenants)
        .where(and(eq(patientTenants.patientId, rid), eq(patientTenants.tenantId, tid)))
        .limit(1);
      break;
    case 'referringDoctor':
    case 'receivingDoctor':
      rows = await db.select({ id: doctors.id }).from(doctors).where(and(eq(doctors.id, rid), eq(doctors.tenantId, tid))).limit(1);
      break;
    case 'visit':
      rows = await db
        .select({ id: visits.id })
        .from(visits)
        .where(and(eq(visits.id, rid), eq(visits.tenantId, tid), patientId ? eq(visits.patientId, hex(patientId) ?? '') : undefined))
        .limit(1);
      break;
    case 'appointment':
      rows = await db.select({ id: appointments.id }).from(appointments).where(and(eq(appointments.id, rid), eq(appointments.tenantId, tid))).limit(1);
      break;
  }
  return rows.length > 0;
}

/** Doctors, patients and visits of the clinic by id, for the audit trail's words. */
export async function referralPartyRecords(tenantId: string, ids: { doctors?: unknown[]; patients?: unknown[]; visits?: unknown[] }, db: DbOrTx = getDb()) {
  const tid = hex(tenantId)!;
  const d = hexes(ids.doctors ?? []);
  const p = hexes(ids.patients ?? []);
  const v = hexes(ids.visits ?? []);
  const [ds, ps, vs] = await Promise.all([
    d.length
      ? db.select({ _id: doctors.id, title: doctors.title, firstName: doctors.firstName, lastName: doctors.lastName }).from(doctors).where(and(eq(doctors.tenantId, tid), inArray(doctors.id, d)))
      : [],
    p.length
      ? db
          .select({ _id: patients.id, firstName: patients.firstName, lastName: patients.lastName, suffix: patients.suffix })
          .from(patients)
          .where(
            and(
              inArray(patients.id, p),
              sql`exists (select 1 from ${patientTenants} pt where pt.patient_id = ${sql.raw('"patients"."id"')} and pt.tenant_id = ${tid})`
            )
          )
      : [],
    v.length ? db.select({ _id: visits.id, visitCode: visits.visitCode }).from(visits).where(and(eq(visits.tenantId, tid), inArray(visits.id, v))) : [],
  ]);
  return { doctors: ds, patients: ps, visits: vs };
}

// ---------------------------------------------------------------------------------------------
// Form suggestions and insights
// ---------------------------------------------------------------------------------------------

/** The clinic's active and on-leave doctors with their specialty, by last then first name. */
export async function referralFormDoctors(tenantId: string, db: DbOrTx = getDb()) {
  return db
    .select({ _id: doctors.id, firstName: doctors.firstName, lastName: doctors.lastName, status: doctors.status, specialty: specializations.name })
    .from(doctors)
    .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
    .where(and(eq(doctors.tenantId, hex(tenantId)!), inArray(doctors.status, ['active', 'on-leave'])))
    .orderBy(asc(doctors.lastName), asc(doctors.firstName));
}

/** Outside clinics and specialties named on earlier referrals, most used first (40 each). */
export async function referralSuggestions(tenantId: string, db: DbOrTx = getDb()): Promise<{ clinics: string[]; specialties: string[] }> {
  const tid = hex(tenantId)!;
  const [clinics, specialties] = await Promise.all([
    db.execute<{ name: string }>(sql`
      select (array_agg(name order by created_at, id, k))[1] as name from (
        select trim(n) as name, r.created_at, r.id, k from referrals r, unnest(array[r.receiving_clinic, r.referring_clinic]) with ordinality as u(n, k)
        where r.tenant_id = ${tid} and coalesce(trim(n), '') <> '') x
      group by lower(name) order by count(*) desc, lower(name) limit 40`),
    db.execute<{ name: string }>(sql`
      select (array_agg(trim(r.specialty) order by r.created_at, r.id))[1] as name from referrals r
      where r.tenant_id = ${tid} and coalesce(r.specialty, '') <> ''
      group by lower(trim(r.specialty)) order by count(*) desc, lower(trim(r.specialty)) limit 40`),
  ]);
  return { clinics: [...clinics].map((r) => r.name), specialties: [...specialties].map((r) => r.name) };
}

export interface ReferralInsights {
  status: Record<string, number>;
  waiting: Map<string, { n: number; oldest: number }>;
  urgentWaiting: number;
  toMe: number | null;
  destinations: { key: string; doctorId: string | null; doctorName: string | null; specialty: string | null; clinic: string | null; n: number }[];
  directions: Record<string, number>;
}

/** The insights panel; `mine` = the doctor's own referrals, `me` = the signed-in doctor. */
export async function referralInsights(tenantId: string, opts: { mine?: string; me: string | null; now: Date }, db: DbOrTx = getDb()): Promise<ReferralInsights> {
  const tid = hex(tenantId)!;
  const scope = sql`r.tenant_id = ${tid} ${opts.mine ? sql`and (r.referring_doctor_id = ${opts.mine} or r.receiving_doctor_id = ${opts.mine})` : sql``}`;
  const now = sql`${opts.now.toISOString()}::timestamptz`;
  const days = sql`floor(extract(epoch from (${now} - r.referred_date)) / 86400)`;
  const bucket = sql.join(
    [
      sql`case`,
      ...WAIT_BUCKETS.filter((b) => b.max !== null).map((b) => sql`when ${days} <= ${b.max} then ${b.key}`),
      sql`else ${WAIT_BUCKETS[WAIT_BUCKETS.length - 1].key} end`,
    ],
    sql` `
  );
  const direction = sql`case
      when r.type = 'doctor_to_doctor' then 'internal'
      when r.type = 'patient_to_patient' then 'patient'
      when r.referring_doctor_id is not null then 'out'
      when coalesce(r.receiving_clinic, '') <> '' and coalesce(r.referring_clinic, '') = '' and coalesce(r.referring_contact_name, '') = '' then 'out'
      else 'in' end`;
  const yearAgo = new Date(opts.now.getTime() - 365 * 86_400_000).toISOString();
  const rows = async <T>(q: SQL) => [...(await db.execute(q))] as unknown as T[];
  const [status, waiting, [urgent], toMe, destinations, directions] = await Promise.all([
    rows<{ k: string; n: string }>(sql`select r.status as k, count(*) as n from referrals r where ${scope} group by 1`),
    rows<{ k: string; n: string; oldest: string }>(
      sql`select ${bucket} as k, count(*) as n, max(${days}) as oldest from referrals r where ${scope} and r.status = 'pending' group by 1`
    ),
    rows<{ n: string }>(sql`select count(*) as n from referrals r where ${scope} and r.status = 'pending' and r.urgency in ('urgent', 'stat')`),
    opts.me
      ? rows<{ n: string }>(sql`select count(*) as n from referrals r where r.tenant_id = ${tid} and r.status = 'pending' and r.receiving_doctor_id = ${opts.me}`)
      : Promise.resolve(null),
    rows<{ key: string; doctorId: string | null; clinic: string | null; n: string; doctorName: string | null; specialty: string | null }>(sql`
      select x.key, x.doctor_id as "doctorId", x.clinic, x.n,
        (select 'Dr. ' || d.first_name || ' ' || d.last_name from doctors d where d.id = x.doctor_id and d.tenant_id = ${tid}) as "doctorName",
        (select s.name from doctors d join specializations s on s.id = d.specialization_id where d.id = x.doctor_id and d.tenant_id = ${tid}) as specialty
      from (
        select case when r.receiving_doctor_id is not null then 'd:' || r.receiving_doctor_id else 'c:' || lower(trim(r.receiving_clinic)) end as key,
          min(r.receiving_doctor_id) as doctor_id, (array_agg(trim(r.receiving_clinic) order by r.created_at, r.id))[1] as clinic, count(*) as n
        from referrals r
        where ${scope} and r.referred_date >= ${yearAgo}::timestamptz and r.status <> 'cancelled'
          and (r.receiving_doctor_id is not null or coalesce(trim(r.receiving_clinic), '') <> '')
        group by 1) x
      order by x.n desc, x.key limit 6`),
    rows<{ k: string; n: string }>(sql`select ${direction} as k, count(*) as n from referrals r where ${scope} group by 1`),
  ]);
  const num = (v: unknown) => Number(v ?? 0);
  return {
    status: Object.fromEntries(status.map((r) => [r.k, num(r.n)])),
    waiting: new Map(waiting.map((r) => [r.k, { n: num(r.n), oldest: num(r.oldest) }])),
    urgentWaiting: num(urgent?.n),
    toMe: toMe ? num(toMe[0]?.n) : null,
    destinations: destinations.map((r) => ({ ...r, n: num(r.n) })),
    directions: Object.fromEntries(directions.map((r) => [r.k, num(r.n)])),
  };
}
