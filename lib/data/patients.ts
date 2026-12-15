import 'server-only';

import { and, asc, desc, eq, getTableColumns, gte, ilike, inArray, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { FOREIGN_KEY_VIOLATION, UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { likeText } from '@/lib/db/search';
import { patientInTenant } from '@/lib/db/scope';
import {
  patientAttachments,
  patientGuardians,
  patientPreExistingConditions,
  patients,
  patientTenants,
} from '@/lib/db/schema';
import { nextPatientCode } from '@/lib/patient-schema';

/**
 * Patient records (Postgres): the record itself, the clinics that share it (patient_tenants),
 * its guardians, conditions and files. Replaces models/Patient for the staff patient routes.
 *
 * API shape: what Mongoose gave, so the clients need no change. `_id`, nested `address`,
 * `contacts`, `identifiers`, `segmentFlags`, `socialHistory`, the child arrays, and `tenantIds`
 * in clinic order (index 0 is the home clinic). A null column is left out, as an unset Mongo
 * field was. The sign-in secrets and the profile photo (Mongo: select:false) never leave here.
 */

export type PatientDoc = Record<string, unknown> & { _id: string };
export type PatientRow = typeof patients.$inferSelect;

/** segmentFlags keys and their columns. */
const FLAG_COLUMNS = {
  isVIP: 'segmentIsVIP',
  isHighRisk: 'segmentIsHighRisk',
  isHighUtilizer: 'segmentIsHighUtilizer',
  hasRecurringNoShow: 'segmentHasRecurringNoShow',
  isPendingVerification: 'segmentIsPendingVerification',
  hasOutstandingBalance: 'segmentHasOutstandingBalance',
} as const;
export type SegmentFlag = keyof typeof FLAG_COLUMNS;

const {
  profileImage: _photo,
  password: _password,
  otp: _otp,
  revokedSessions: _revoked,
  loginQrTokenHash: _qrHash,
  loginQrTokenExpiry: _qrExpiry,
  loginQrTenantId: _qrTenant,
  passwordTenantId: _passwordTenant,
  readNotificationIds: _read,
  ...recordColumns
} = getTableColumns(patients);

type RecordRow = Omit<
  PatientRow,
  | 'profileImage' | 'password' | 'otp' | 'revokedSessions' | 'loginQrTokenHash' | 'loginQrTokenExpiry'
  | 'loginQrTenantId' | 'passwordTenantId' | 'readNotificationIds'
>;

type Children = {
  tenantIds: string[];
  guardians: (typeof patientGuardians.$inferSelect)[];
  conditions: (typeof patientPreExistingConditions.$inferSelect)[];
  attachments?: Partial<typeof patientAttachments.$inferSelect>[];
};

/** Copies the keys whose value is set (not null/undefined); returns undefined when none is. */
function compact(values: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

/** "Juan Santos Dela Cruz Jr." (the Mongoose fullName virtual). */
export const patientFullName = (p: { firstName?: unknown; middleName?: unknown; lastName?: unknown; suffix?: unknown }) =>
  [p.firstName, p.middleName, p.lastName, p.suffix].filter(Boolean).join(' ');

function toDoc(row: RecordRow, children: Children, virtuals: boolean): PatientDoc {
  const {
    id,
    addressStreet, addressCity, addressState, addressZipCode,
    contactsPhone, contactsEmail, contactsAddress,
    identifiersPhilHealth, identifiersGovId, identifiersOther,
    segmentIsVIP, segmentIsHighRisk, segmentIsHighUtilizer, segmentHasRecurringNoShow,
    segmentIsPendingVerification, segmentHasOutstandingBalance,
    ...plain
  } = row;
  const doc: PatientDoc = { _id: id };
  for (const [k, v] of Object.entries(plain)) if (v !== null && v !== undefined) doc[k] = v;

  const address = compact({ street: addressStreet, city: addressCity, state: addressState, zipCode: addressZipCode });
  if (address) doc.address = address;
  const contacts = compact({ phone: contactsPhone, email: contactsEmail, address: contactsAddress });
  if (contacts) doc.contacts = contacts;
  const identifiers = compact({ philHealth: identifiersPhilHealth, govId: identifiersGovId, other: identifiersOther });
  if (identifiers) doc.identifiers = identifiers;
  doc.segmentFlags = {
    isVIP: segmentIsVIP,
    isHighRisk: segmentIsHighRisk,
    isHighUtilizer: segmentIsHighUtilizer,
    hasRecurringNoShow: segmentHasRecurringNoShow,
    isPendingVerification: segmentIsPendingVerification,
    hasOutstandingBalance: segmentHasOutstandingBalance,
  };
  // Mongoose filled these in on every read.
  const social = (plain.socialHistory ?? {}) as Record<string, unknown>;
  doc.socialHistory = { ...social, smoker: social.smoker ?? 'unknown', alcohol: social.alcohol ?? 'unknown', drugs: social.drugs ?? 'unknown' };
  if (doc.medicalHistory === undefined) doc.medicalHistory = '';

  doc.tenantIds = children.tenantIds;
  if (children.guardians.length) {
    doc.guardians = children.guardians.map((g) =>
      compact({
        patient: g.guardianPatientId,
        relationship: g.relationship,
        source: g.source,
        tenantId: g.tenantId,
        addedBy: g.addedById,
        addedAt: g.addedAt,
      })
    );
  }
  doc.preExistingConditions = children.conditions.map((c) =>
    compact({ _id: c.id, condition: c.condition, diagnosisDate: c.diagnosisDate, status: c.status, notes: c.notes })
  );
  if (children.attachments) {
    doc.attachments = children.attachments.map(({ id: fileId, patientId: _p, position: _pos, uploadedById, ...a }) =>
      compact({ _id: fileId, ...a, uploadedBy: uploadedById })
    );
  }
  if (virtuals) {
    doc.id = id;
    doc.fullName = patientFullName(row);
  }
  return doc;
}

type AttachmentMode = { tenantId: string; withUrl?: boolean } | null;

/** Loads the child rows for a page of patients in four queries, keyed by patient id. */
async function loadChildren(ids: string[], files: AttachmentMode, db: DbOrTx): Promise<Map<string, Children>> {
  const byId = new Map<string, Children>(
    ids.map((id) => [id, { tenantIds: [], guardians: [], conditions: [], attachments: files ? [] : undefined }])
  );
  if (!ids.length) return byId;
  const { url: _url, ...fileMeta } = getTableColumns(patientAttachments);
  const [links, guardians, conditions, attachments] = await Promise.all([
    db
      .select({ patientId: patientTenants.patientId, tenantId: patientTenants.tenantId })
      .from(patientTenants)
      .where(inArray(patientTenants.patientId, ids))
      .orderBy(asc(patientTenants.position)),
    db
      .select()
      .from(patientGuardians)
      .where(inArray(patientGuardians.patientId, ids))
      .orderBy(asc(patientGuardians.addedAt), asc(patientGuardians.id)),
    db
      .select()
      .from(patientPreExistingConditions)
      .where(inArray(patientPreExistingConditions.patientId, ids))
      .orderBy(asc(patientPreExistingConditions.position)),
    files
      ? db
          .select(files.withUrl ? getTableColumns(patientAttachments) : fileMeta)
          .from(patientAttachments)
          // A file belongs to the clinic that uploaded it; other clinics never see it.
          .where(and(inArray(patientAttachments.patientId, ids), eq(patientAttachments.tenantId, files.tenantId)))
          .orderBy(asc(patientAttachments.position))
      : Promise.resolve([] as Partial<typeof patientAttachments.$inferSelect>[]),
  ]);
  for (const l of links) byId.get(l.patientId)?.tenantIds.push(l.tenantId);
  for (const g of guardians) byId.get(g.patientId)?.guardians.push(g);
  for (const c of conditions) byId.get(c.patientId)?.conditions.push(c);
  for (const a of attachments) byId.get(a.patientId!)?.attachments?.push(a);
  return byId;
}

async function toDocs(rows: RecordRow[], files: AttachmentMode, virtuals: boolean, db: DbOrTx): Promise<PatientDoc[]> {
  const children = await loadChildren(rows.map((r) => r.id), files, db);
  return rows.map((r) => toDoc(r, children.get(r.id)!, virtuals));
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────

export type PatientListQuery = {
  search?: string;
  sex?: 'male' | 'female' | 'other';
  active?: boolean;
  /** Born on or after. */
  bornFrom?: Date;
  /** Born on or before. */
  bornTo?: Date;
  /** Any of these tags. */
  tags?: string[];
  /** Every one of these flags. */
  flags?: SegmentFlag[];
  city?: string;
  state?: string;
  sortBy?: 'name' | 'dateOfBirth' | 'patientCode' | 'createdAt' | 'updatedAt' | 'lastName' | 'firstName';
  sortOrder?: 'asc' | 'desc';
  limit: number;
  offset: number;
};

function listFilter(tenantId: string, q: PatientListQuery): SQL {
  const where: (SQL | undefined)[] = [];
  if (q.search) {
    const text = q.search.slice(0, 100);
    const pattern = likeText(text);
    // With digits in it, the phone is matched on the digits alone (the box may hold "0917 123").
    const digits = /\d/.test(text) ? text.replace(/\D/g, '').slice(0, 20) : null;
    where.push(
      or(
        ilike(patients.firstName, pattern),
        ilike(patients.lastName, pattern),
        ilike(patients.middleName, pattern),
        ilike(patients.email, pattern),
        ilike(patients.phone, digits !== null ? likeText(digits) : pattern),
        ilike(patients.patientCode, pattern),
        ilike(patients.addressCity, pattern),
        ilike(patients.addressState, pattern)
      )
    );
  }
  if (q.sex) where.push(eq(patients.sex, q.sex));
  if (q.active !== undefined) where.push(eq(patients.active, q.active));
  if (q.bornFrom) where.push(gte(patients.dateOfBirth, q.bornFrom));
  if (q.bornTo) where.push(lte(patients.dateOfBirth, q.bornTo));
  if (q.tags?.length) where.push(sql`${patients.tags} && ${sql.param(q.tags)}::text[]`);
  for (const flag of q.flags ?? []) where.push(eq(patients[FLAG_COLUMNS[flag]], true));
  if (q.city) where.push(ilike(patients.addressCity, likeText(q.city.slice(0, 100))));
  if (q.state) where.push(ilike(patients.addressState, likeText(q.state.slice(0, 100))));
  return patientInTenant(tenantId, ...where);
}

/** One page of this clinic's patients for /api/patients, without files, and the total. */
export async function listClinicPatients(
  tenantId: string,
  q: PatientListQuery,
  db: DbOrTx = getDb()
): Promise<{ rows: PatientDoc[]; total: number }> {
  const where = listFilter(tenantId, q);
  const dir = q.sortOrder === 'asc' ? asc : desc;
  const order =
    q.sortBy === 'name'
      ? [dir(patients.lastName), dir(patients.firstName)]
      : [dir(patients[q.sortBy ?? 'createdAt'])];
  const [rows, [{ total }]] = await Promise.all([
    db
      .select(recordColumns)
      .from(patients)
      .where(where)
      .orderBy(...order, dir(patients.id))
      .limit(q.limit)
      .offset(q.offset),
    db.select({ total: sql<number>`count(*)::int` }).from(patients).where(where),
  ]);
  return { rows: await toDocs(rows, null, false, db), total };
}

/** How many patients this clinic has (plan limits). */
export async function countClinicPatients(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(patientTenants)
    .where(eq(patientTenants.tenantId, tenantId));
  return n;
}

/**
 * One patient of this clinic, as the clinic may see it: only the files it uploaded, without their
 * contents (they open through ./files/[fileId]), and with `id` and `fullName` as Mongoose's
 * toObject added them.
 */
export async function getClinicPatient(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<PatientDoc | null> {
  const [row] = await db.select(recordColumns).from(patients).where(patientInTenant(tenantId, eq(patients.id, id)));
  if (!row) return null;
  const [doc] = await toDocs([row], { tenantId }, true, db);
  return doc;
}

/** Whether a patient belongs to this clinic. */
export async function clinicPatientExists(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(String(id).toLowerCase())) return false;
  const [row] = await db
    .select({ id: patients.id })
    .from(patients)
    .where(patientInTenant(tenantId, eq(patients.id, String(id).toLowerCase())))
    .limit(1);
  return !!row;
}

/** Which of these patient ids belong to this clinic (lowercased). */
export async function clinicPatientIdsAmong(tenantId: string, ids: string[], db: DbOrTx = getDb()): Promise<Set<string>> {
  const wanted = [...new Set(ids.map((id) => String(id).toLowerCase()).filter(isHexId))];
  if (!wanted.length) return new Set();
  const rows = await db.select({ id: patients.id }).from(patients).where(patientInTenant(tenantId, inArray(patients.id, wanted)));
  return new Set(rows.map((r) => r.id));
}

/**
 * One patient of this clinic for the patient export: the clinic's own files with their contents
 * (as the lean document carried them), no virtuals. Pass it through patientRecordForClinic.
 */
export async function getClinicPatientForExport(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<PatientDoc | null> {
  if (!isHexId(id.toLowerCase())) return null;
  const [row] = await db.select(recordColumns).from(patients).where(patientInTenant(tenantId, eq(patients.id, id.toLowerCase())));
  if (!row) return null;
  const [doc] = await toDocs([row], { tenantId, withUrl: true }, false, db);
  return doc;
}

/**
 * A patient's own record, whatever clinics it belongs to (the patient's session reads it), without
 * files. Only for callers that already established who may see it.
 */
export async function getPatientRecord(id: string, db: DbOrTx = getDb()): Promise<PatientDoc | null> {
  const [row] = await db.select(recordColumns).from(patients).where(eq(patients.id, id));
  if (!row) return null;
  const [doc] = await toDocs([row], null, false, db);
  return doc;
}

/** Several records by id, whatever their clinics, without files (a patient's own linked records). */
export async function getPatientRecords(ids: string[], db: DbOrTx = getDb()): Promise<PatientDoc[]> {
  const wanted = [...new Set(ids.map((id) => id.toLowerCase()))].filter(isHexId);
  if (!wanted.length) return [];
  const rows = await db.select(recordColumns).from(patients).where(inArray(patients.id, wanted));
  return toDocs(rows, null, false, db);
}

/**
 * These patients of this clinic for a bulk export: the record without files, in id order.
 * Ids that aren't this clinic's are skipped.
 */
export async function exportClinicPatients(tenantId: string, ids: string[], db: DbOrTx = getDb()): Promise<PatientDoc[]> {
  const wanted = [...new Set(ids.map((id) => id.toLowerCase()))].filter(isHexId);
  if (!wanted.length) return [];
  const rows = await db
    .select(recordColumns)
    .from(patients)
    .where(patientInTenant(tenantId, inArray(patients.id, wanted)))
    .orderBy(asc(patients.id));
  return toDocs(rows, null, false, db);
}

/** Whether a patient of this clinic has this email (self-registration's duplicate check). */
export async function clinicHasPatientEmail(tenantId: string, email: string, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db
    .select({ id: patients.id })
    .from(patients)
    .where(patientInTenant(tenantId, eq(patients.email, email)))
    .limit(1);
  return !!row;
}

/**
 * The patient of this clinic with this email and one of these phone spellings (public booking
 * reuses a record only when both match). Oldest id first when several do.
 */
export async function clinicPatientByEmailAndPhone(
  tenantId: string,
  email: string,
  phones: string[],
  db: DbOrTx = getDb()
): Promise<{ id: string; firstName: string; lastName: string; phone: string } | null> {
  if (!phones.length) return null;
  const [row] = await db
    .select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName, phone: patients.phone })
    .from(patients)
    .where(patientInTenant(tenantId, eq(patients.email, email), inArray(patients.phone, phones)))
    .orderBy(asc(patients.id))
    .limit(1);
  return row ?? null;
}

// ── Contact basics ───────────────────────────────────────────────────────────────────

export type PatientContact = {
  _id: string;
  firstName: string;
  lastName: string;
  patientCode: string | null;
  dateOfBirth: Date;
  phone: string;
  email: string | null;
  active: boolean;
};

export const contactColumns = {
  _id: patients.id,
  firstName: patients.firstName,
  lastName: patients.lastName,
  patientCode: patients.patientCode,
  dateOfBirth: patients.dateOfBirth,
  phone: patients.phone,
  email: patients.email,
  active: patients.active,
};

/** Records among `recordIds`, optionally only those at `tenantId` and only active ones. */
export async function patientContacts(
  recordIds: unknown[],
  options: { tenantId?: string; activeOnly?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<PatientContact[]> {
  const wanted = [...new Set(recordIds.map((id) => String(id).toLowerCase()))].filter(isHexId);
  if (!wanted.length) return [];
  return db
    .select(contactColumns)
    .from(patients)
    .where(
      and(
        inArray(patients.id, wanted),
        options.activeOnly ? eq(patients.active, true) : undefined,
        options.tenantId ? patientInTenant(options.tenantId) : undefined
      )
    )
    .orderBy(asc(patients.id));
}

/**
 * A clinic's active patients for a broadcast, at most `limit`: optionally only those whose city
 * contains `city`, and only those with a PhilHealth number or another insurance identifier.
 */
export async function broadcastAudience(
  tenantId: string,
  filters: { city?: string; hasInsurance?: boolean },
  limit: number,
  db: DbOrTx = getDb()
): Promise<PatientContact[]> {
  const city = filters.city?.trim().slice(0, 100);
  return db
    .select(contactColumns)
    .from(patients)
    .where(
      and(
        patientInTenant(tenantId),
        eq(patients.active, true),
        city ? ilike(patients.addressCity, likeText(city)) : undefined,
        filters.hasInsurance ? sql`(${patients.identifiersPhilHealth} is not null or ${patients.identifiersOther} is not null)` : undefined
      )
    )
    .orderBy(asc(patients.id))
    .limit(limit);
}

// ── Files ────────────────────────────────────────────────────────────────────────────────

export type PatientAttachmentRow = typeof patientAttachments.$inferSelect;

/** Bytes of files on the record (all clinics), for the inline-storage budget. */
export async function patientAttachmentBytes(patientId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`coalesce(sum(${patientAttachments.size}), 0)`.mapWith(Number) })
    .from(patientAttachments)
    .where(eq(patientAttachments.patientId, patientId));
  return row?.n ?? 0;
}

/**
 * Attach a file to a patient of this clinic, after its current files. Null when the patient isn't
 * at the clinic. The patient row is locked so parallel uploads get distinct positions.
 */
export async function addPatientAttachment(
  tenantId: string,
  patientId: string,
  file: { filename: string; contentType: string; size: number; url: string; notes?: string; uploadedById?: string | null; uploadDate?: Date },
  db: DbOrTx = getDb()
): Promise<PatientAttachmentRow | null> {
  return db.transaction(async (tx) => {
    const [patient] = await tx.select({ id: patients.id }).from(patients).where(patientInTenant(tenantId, eq(patients.id, patientId))).for('update');
    if (!patient) return null;
    const [{ next }] = await tx
      .select({ next: sql<number>`coalesce(max(${patientAttachments.position}) + 1, 0)`.mapWith(Number) })
      .from(patientAttachments)
      .where(eq(patientAttachments.patientId, patientId));
    const [row] = await tx
      .insert(patientAttachments)
      .values({
        id: newId(),
        patientId,
        position: next,
        filename: file.filename,
        contentType: file.contentType,
        size: file.size,
        url: file.url,
        notes: file.notes ?? null,
        uploadedById: file.uploadedById && /^[0-9a-f]{24}$/i.test(file.uploadedById) ? file.uploadedById : null,
        tenantId,
        uploadDate: file.uploadDate ?? new Date(),
      })
      .returning();
    return row;
  });
}

const ownFile = (tenantId: string, patientId: string, fileId: string) =>
  and(
    eq(patientAttachments.id, fileId.toLowerCase()),
    eq(patientAttachments.patientId, patientId),
    eq(patientAttachments.tenantId, tenantId),
    // The patient must still be at this clinic.
    sql`exists (select 1 from ${patientTenants} pt where pt.patient_id = ${patientAttachments.patientId} and pt.tenant_id = ${tenantId})`
  );

/** One of this clinic's own files on the patient (with its url), or null. */
export async function getOwnPatientAttachment(tenantId: string, patientId: string, fileId: string, db: DbOrTx = getDb()) {
  const [row] = await db.select().from(patientAttachments).where(ownFile(tenantId, patientId, fileId));
  return row ?? null;
}

/** Remove one of this clinic's own files; returns the removed row (for its stored copy) or null. */
export async function removeOwnPatientAttachment(tenantId: string, patientId: string, fileId: string, db: DbOrTx = getDb()) {
  const [row] = await db.delete(patientAttachments).where(ownFile(tenantId, patientId, fileId)).returning();
  return row ?? null;
}

/** An attachment as the API returned the Mongo subdocument (url left out by the caller when needed). */
export function attachmentDoc(row: PatientAttachmentRow): Record<string, unknown> {
  const { id, patientId: _p, position: _pos, uploadedById, ...rest } = row;
  return compact({ _id: id, ...rest, uploadedBy: uploadedById }) ?? { _id: id };
}

// ── Writing ──────────────────────────────────────────────────────────────────────────────

/** A value the database can't take (a date that doesn't parse). The route answers 400. */
export class PatientInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatientInputError';
  }
}

type Input = Record<string, any>;

const blank = (v: unknown) => v === '' || v === null;

function toDate(v: unknown, field: string): Date | null {
  if (blank(v) || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  if (isNaN(d.getTime())) throw new PatientInputError(`${field} is not a valid date`);
  return d;
}

/** A date inside a jsonb value, stored as Mongo stored it once JSON-encoded (ISO). */
const isoDate = (v: unknown, field: string) => toDate(v, field)?.toISOString();

function immunizationsJson(list: Input[]) {
  return list.map((i) => {
    const date = isoDate(i.date, 'immunizations.date');
    const { date: _d, ...rest } = i;
    return date ? { ...rest, date } : rest;
  });
}

function discountJson(value: Input) {
  const out: Input = { ...value };
  for (const key of ['pwd', 'membership'] as const) {
    if (out[key]?.expiryDate !== undefined) {
      const expiryDate = isoDate(out[key].expiryDate, `discountEligibility.${key}.expiryDate`);
      const { expiryDate: _e, ...rest } = out[key];
      out[key] = expiryDate ? { ...rest, expiryDate } : rest;
    }
  }
  return out;
}

const SCALARS = ['firstName', 'middleName', 'lastName', 'suffix', 'sex', 'civilStatus', 'nationality', 'occupation', 'email', 'phone', 'active'] as const;
const WHOLE_JSON = ['allergies', 'familyHistory'] as const;
const ADDRESS = { street: 'addressStreet', city: 'addressCity', state: 'addressState', zipCode: 'addressZipCode' } as const;

/**
 * Column values for the fields in `input` (the API shape of lib/patient-schema). A field sent
 * blank ('' or null) is cleared. Grouped fields follow the old $set/$unset paths:
 * address, identifiers, emergencyContact and socialHistory are written key by key (a key the
 * form doesn't send survives); contacts, segmentFlags and the arrays are replaced whole.
 */
function columnsFor(input: Input): Record<string, unknown> {
  const set: Record<string, unknown> = {};
  for (const key of SCALARS) if (key in input) set[key] = blank(input[key]) ? null : input[key];
  if ('dateOfBirth' in input) set.dateOfBirth = toDate(input.dateOfBirth, 'dateOfBirth');
  // Mongoose read a missing history as ''.
  if ('medicalHistory' in input) set.medicalHistory = blank(input.medicalHistory) ? '' : input.medicalHistory;
  for (const key of WHOLE_JSON) if (key in input) set[key] = blank(input[key]) ? null : input[key];
  if ('immunizations' in input) set.immunizations = blank(input.immunizations) ? null : immunizationsJson(input.immunizations);
  if ('discountEligibility' in input) {
    set.discountEligibility = blank(input.discountEligibility) ? null : discountJson(input.discountEligibility);
  }
  if ('tags' in input) set.tags = blank(input.tags) ? [] : input.tags;

  if ('address' in input) {
    const address = input.address ?? {};
    if (blank(input.address)) for (const col of Object.values(ADDRESS)) set[col] = null;
    else for (const [key, col] of Object.entries(ADDRESS)) if (key in address) set[col] = blank(address[key]) ? null : address[key];
  }
  if ('contacts' in input) {
    const c = input.contacts ?? {};
    set.contactsPhone = blank(c.phone) ? null : c.phone ?? null;
    set.contactsEmail = blank(c.email) || c.email == null ? null : String(c.email).toLowerCase();
    set.contactsAddress = blank(c.address) ? null : c.address ?? null;
  }
  if ('identifiers' in input) {
    const ids = input.identifiers ?? {};
    if (blank(input.identifiers)) {
      set.identifiersPhilHealth = null;
      set.identifiersGovId = null;
      set.identifiersOther = null;
    } else {
      if ('philHealth' in ids) set.identifiersPhilHealth = blank(ids.philHealth) ? null : ids.philHealth;
      if ('govId' in ids) set.identifiersGovId = blank(ids.govId) ? null : ids.govId;
      if ('other' in ids) set.identifiersOther = blank(ids.other) ? null : ids.other;
    }
  }
  if ('segmentFlags' in input) {
    const flags = input.segmentFlags ?? {};
    for (const [key, col] of Object.entries(FLAG_COLUMNS)) set[col] = flags[key] === true;
  }
  return set;
}

/** jsonb key-by-key update: `col || {set keys} - {cleared keys}`, or null when the value was cleared. */
function mergeJson(column: typeof patients.emergencyContact | typeof patients.socialHistory, value: unknown): SQL | null {
  if (blank(value) || typeof value !== 'object') return null;
  const put: Record<string, unknown> = {};
  const drop: string[] = [];
  for (const [k, v] of Object.entries(value as Input)) {
    if (v === undefined) continue;
    if (blank(v)) drop.push(k);
    else put[k] = v;
  }
  return sql`(coalesce(${column}, '{}'::jsonb) || ${JSON.stringify(put)}::jsonb) - ${sql.param(drop)}::text[]`;
}

function conditionRows(patientId: string, list: Input[]) {
  return list.map((c, position) => ({
    id: newId(),
    patientId,
    position,
    condition: c.condition,
    diagnosisDate: toDate(c.diagnosisDate, 'preExistingConditions.diagnosisDate'),
    status: c.status ?? 'active',
    notes: blank(c.notes) ? null : c.notes ?? null,
  }));
}

/**
 * A new patient of this clinic (staff registration): the record, its link to the clinic as home
 * clinic, and its conditions, in one transaction. The code comes from the global CLINIC-n
 * sequence; a legacy code the counter didn't know about is skipped (up to three tries).
 */
export async function createClinicPatient(
  tenantId: string,
  input: Input,
  options: { selfRegistered?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<PatientDoc> {
  const id = newId();
  const values = columnsFor(input);
  // The patient filled in the form themselves; the first staff save clears it.
  if (options.selfRegistered) values.selfRegistered = true;
  if ('emergencyContact' in input && !blank(input.emergencyContact)) values.emergencyContact = input.emergencyContact;
  if ('socialHistory' in input && !blank(input.socialHistory)) values.socialHistory = input.socialHistory;

  return db.transaction(async (tx) => {
    for (let attempt = 0; ; attempt++) {
      try {
        // The code is drawn outside the savepoint, so a skipped code stays used.
        const patientCode = await nextPatientCode(tx);
        await tx.transaction(async (sp) => {
          await sp.insert(patients).values({ ...(values as typeof patients.$inferInsert), id, patientCode });
        });
        break;
      } catch (error) {
        const e = pgError(error);
        if (attempt < 2 && e?.code === UNIQUE_VIOLATION && e.constraint === 'patients_patient_code_uq') continue;
        throw error;
      }
    }
    await tx.insert(patientTenants).values({ patientId: id, tenantId, position: 0 });
    if (Array.isArray(input.preExistingConditions) && input.preExistingConditions.length) {
      await tx.insert(patientPreExistingConditions).values(conditionRows(id, input.preExistingConditions));
    }
    return (await getClinicPatient(tenantId, id, tx))!;
  });
}

/**
 * A staff edit of a patient of this clinic. `input` is the API shape (see columnsFor). A staff
 * save also confirms a self-registered record; `clearAccountId` takes the record out of its
 * cross-clinic login group (phone or birth date changed). Returns the record as the clinic sees
 * it, or null when it isn't this clinic's patient.
 */
export async function updateClinicPatient(
  tenantId: string,
  id: string,
  input: Input,
  options: { clearAccountId?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<PatientDoc | null> {
  const values: Record<string, unknown> = { ...columnsFor(input), selfRegistered: null };
  if ('emergencyContact' in input) values.emergencyContact = mergeJson(patients.emergencyContact, input.emergencyContact);
  if ('socialHistory' in input) values.socialHistory = mergeJson(patients.socialHistory, input.socialHistory);
  if (options.clearAccountId) values.accountId = null;

  return db.transaction(async (tx) => {
    const updated = await tx
      .update(patients)
      .set(values)
      .where(patientInTenant(tenantId, eq(patients.id, id)))
      .returning({ id: patients.id });
    if (!updated.length) return null;
    if ('preExistingConditions' in input) {
      await tx.delete(patientPreExistingConditions).where(eq(patientPreExistingConditions.patientId, id));
      if (Array.isArray(input.preExistingConditions) && input.preExistingConditions.length) {
        await tx.insert(patientPreExistingConditions).values(conditionRows(id, input.preExistingConditions));
      }
    }
    return getClinicPatient(tenantId, id, tx);
  });
}

export type RemovedPatient = { firstName: string; lastName: string; suffix: string | null; patientCode: string | null };

export type RemovePatientResult =
  | { outcome: 'none' }
  /** Other records (visits, invoices, an eMCR account…) still name the patient. */
  | { outcome: 'in-use'; patient: RemovedPatient }
  | { outcome: 'deleted'; patient: RemovedPatient }
  | { outcome: 'unlinked'; patient: RemovedPatient; otherClinics: number };

/**
 * Takes a patient off this clinic. A record other clinics share is only unlinked from this one
 * (the next clinic in order becomes the home clinic); otherwise it is deleted, with the family
 * links that name it. When other records still point at it, nothing changes.
 */
export async function removeClinicPatient(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<RemovePatientResult> {
  return db.transaction(async (tx) => {
    const [patient] = await tx
      .select({
        firstName: patients.firstName,
        lastName: patients.lastName,
        suffix: patients.suffix,
        patientCode: patients.patientCode,
      })
      .from(patients)
      .where(patientInTenant(tenantId, eq(patients.id, id)))
      .for('update');
    if (!patient) return { outcome: 'none' } as const;

    const [{ others }] = await tx
      .select({ others: sql<number>`count(*)::int` })
      .from(patientTenants)
      .where(and(eq(patientTenants.patientId, id), ne(patientTenants.tenantId, tenantId)));

    if (others > 0) {
      await tx.delete(patientTenants).where(and(eq(patientTenants.patientId, id), eq(patientTenants.tenantId, tenantId)));
      // Keep the positions 0..n-1, so position 0 is still the home clinic.
      await tx.execute(sql`
        update ${patientTenants} pt set position = r.rn - 1
        from (select tenant_id, row_number() over (order by position) as rn from ${patientTenants} where patient_id = ${id}) r
        where pt.patient_id = ${id} and pt.tenant_id = r.tenant_id`);
      return { outcome: 'unlinked', patient, otherClinics: others } as const;
    }

    try {
      await tx.transaction(async (sp) => {
        await sp.delete(patientGuardians).where(eq(patientGuardians.guardianPatientId, id));
        await sp.delete(patients).where(eq(patients.id, id));
      });
    } catch (error) {
      if (pgError(error)?.code === FOREIGN_KEY_VIOLATION) return { outcome: 'in-use', patient } as const;
      throw error;
    }
    return { outcome: 'deleted', patient } as const;
  });
}

// ── Booking restriction (no-show policy) ─────────────────────────────────────────────────

export type AppointmentRestriction = NonNullable<PatientRow['appointmentRestriction']>;

/** A patient of this clinic with what the no-show policy needs, or null. */
export async function patientRestrictionState(tenantId: string, patientId: string, db: DbOrTx = getDb()) {
  if (!isHexId(patientId.toLowerCase())) return null;
  const [row] = await db
    .select({
      _id: patients.id,
      firstName: patients.firstName,
      lastName: patients.lastName,
      email: patients.email,
      phone: patients.phone,
      appointmentRestriction: patients.appointmentRestriction,
      noShowNotifiedCount: patients.noShowNotifiedCount,
    })
    .from(patients)
    .where(patientInTenant(tenantId, eq(patients.id, patientId.toLowerCase())));
  return row ?? null;
}

/** Save the policy's outcome on the patient (the restriction is on the record, across clinics, as in Mongo). */
export async function setPatientRestriction(
  patientId: string,
  update: { appointmentRestriction?: AppointmentRestriction; restrictionAppliedAt?: Date; noShowNotifiedCount?: number },
  db: DbOrTx = getDb()
): Promise<void> {
  if (!Object.keys(update).length) return;
  await db.update(patients).set({ ...update, updatedAt: new Date() }).where(eq(patients.id, patientId.toLowerCase()));
}

/** A patient's senior / PWD / membership discount details, as stored. */
export async function patientDiscountEligibility(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<PatientRow['discountEligibility']> {
  if (!isHexId(String(id).toLowerCase())) return null;
  const [row] = await db
    .select({ discountEligibility: patients.discountEligibility })
    .from(patients)
    .where(patientInTenant(tenantId, eq(patients.id, String(id).toLowerCase())));
  return row?.discountEligibility ?? null;
}
