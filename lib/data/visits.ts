import 'server-only';

import { and, asc, count, desc, eq, getTableColumns, gte, ilike, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { nextSequence, formatCode } from '@/lib/db/counters';
import { patientInTenant } from '@/lib/db/scope';
import { likeText } from '@/lib/db/search';
import { FOREIGN_KEY_VIOLATION, pgError } from '@/lib/db/errors';
import { claimFree } from '@/lib/db/claims';
import { ACTIVE_STATUSES, createAppointment, nextAppointmentCode, type AppointmentRow, type AppointmentValues } from '@/lib/data/appointments';
import {
  appointments,
  imaging,
  labResults,
  patients,
  prescriptions,
  procedures,
  queues,
  users,
  visitAttachments,
  visitDiagnoses,
  visitImaging,
  visitLabResults,
  visitPrescriptions,
  visitProcedures,
  visits,
  visitTreatmentMedications,
} from '@/lib/db/schema';

/**
 * Visits (Postgres). Replaces models/Visit for the staff visit routes and the patient pages that
 * read visits.
 *
 * API shape: what Mongoose `.lean()` gave. `_id`; the refs under their Mongo names (`patient`,
 * `provider`, `contentAuthor`, `followUpAppointmentId`); `diagnoses` and
 * `treatmentPlan.medications` with their `_id`s; `treatmentPlan` always present with its three
 * lists and `followUp.reminderSent`, as Mongoose's nested defaults stored it; the linked orders
 * as id lists (`prescriptions`, `labsOrdered`, `imagingOrdered`, `proceduresPerformed`). A null
 * column is left out. File contents (`attachments[].url`) are only returned by
 * getVisitAttachment and the patient export.
 *
 * Postgres has no validate hook: the digital-signature rule lives in visitValues.
 */

export type VisitRow = typeof visits.$inferSelect;
export type VisitStatus = VisitRow['status'];
export type VisitDoc = Record<string, unknown> & { _id: string; status: VisitStatus };

export const VISIT_TYPES = ['consultation', 'follow-up', 'checkup', 'emergency', 'teleconsult', 'vaccination'] as const;
export const VISIT_STATUSES: VisitStatus[] = ['draft', 'open', 'closed', 'cancelled'];
// The visits list leads with notes still being written; finished and voided ones sink.
const STATUS_RANK = ['open', 'draft', 'closed', 'cancelled'];

/** A value the database can't take (a date that doesn't parse, an incomplete signature). The route answers 400. */
export class VisitInputError extends Error {
  constructor(message = 'Invalid visit data') {
    super(message);
    this.name = 'VisitInputError';
  }
}

const lower = (id: string) => id.toLowerCase();

// ── Shape ────────────────────────────────────────────────────────────────────────────────

type AttachmentMeta = Omit<typeof visitAttachments.$inferSelect, 'url'> & { url?: string | null };

type Children = {
  diagnoses: (typeof visitDiagnoses.$inferSelect)[];
  medications: (typeof visitTreatmentMedications.$inferSelect)[];
  attachments?: AttachmentMeta[];
  prescriptions?: string[];
  labsOrdered?: string[];
  imagingOrdered?: string[];
  proceduresPerformed?: string[];
};

function compact(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

const RENAMED: Partial<Record<keyof VisitRow, string>> = {
  id: '_id',
  patientId: 'patient',
  providerId: 'provider',
  contentAuthorId: 'contentAuthor',
};

const TREATMENT_PLAN_COLUMNS = new Set<string>([
  'treatmentPlanProcedures',
  'treatmentPlanLifestyle',
  'treatmentPlanFollowUpDate',
  'treatmentPlanFollowUpInstructions',
  'treatmentPlanFollowUpReminderSent',
]);

/** The lean API shape of a row (children as loaded; lists not loaded are left out). */
export function visitDoc(row: Partial<VisitRow>, children?: Children): VisitDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined || TREATMENT_PLAN_COLUMNS.has(key)) continue;
    doc[RENAMED[key as keyof VisitRow] ?? key] = value;
  }
  if (children) {
    doc.diagnoses = children.diagnoses.map((d) => compact({ _id: d.id, code: d.code, description: d.description, primary: d.primary }));
    doc.treatmentPlan = {
      medications: children.medications.map((m) =>
        compact({ _id: m.id, name: m.name, dosage: m.dosage, frequency: m.frequency, duration: m.duration, quantity: m.quantity, instructions: m.instructions })
      ),
      procedures: row.treatmentPlanProcedures ?? [],
      lifestyle: row.treatmentPlanLifestyle ?? [],
      followUp: compact({
        date: row.treatmentPlanFollowUpDate,
        instructions: row.treatmentPlanFollowUpInstructions,
        reminderSent: row.treatmentPlanFollowUpReminderSent ?? false,
      }),
    };
    if (children.attachments) {
      doc.attachments = children.attachments.map(({ id, visitId: _v, position: _p, uploadedById, ...a }) =>
        compact({ _id: id, ...a, uploadedBy: uploadedById })
      );
    }
    for (const key of ['prescriptions', 'labsOrdered', 'imagingOrdered', 'proceduresPerformed'] as const) {
      if (children[key]) doc[key] = children[key];
    }
  }
  return doc as VisitDoc;
}

type LoadOptions = {
  /** File metadata (`withUrl` adds the contents). */
  attachments?: boolean | 'withUrl';
  /** The linked prescription, lab, imaging and procedure ids. */
  links?: boolean;
};

/** Child rows for a set of visits, keyed by visit id. */
async function loadChildren(ids: string[], opts: LoadOptions, db: DbOrTx): Promise<Map<string, Children>> {
  const byId = new Map<string, Children>(
    ids.map((id) => [
      id,
      {
        diagnoses: [],
        medications: [],
        ...(opts.attachments ? { attachments: [] } : {}),
        ...(opts.links ? { prescriptions: [], labsOrdered: [], imagingOrdered: [], proceduresPerformed: [] } : {}),
      },
    ])
  );
  if (!ids.length) return byId;
  const { url: _url, ...fileMeta } = getTableColumns(visitAttachments);
  const none = Promise.resolve([] as { visitId: string; ref: string }[]);
  const [dx, meds, files, rx, labs, img, procs] = await Promise.all([
    db.select().from(visitDiagnoses).where(inArray(visitDiagnoses.visitId, ids)).orderBy(asc(visitDiagnoses.position)),
    db
      .select()
      .from(visitTreatmentMedications)
      .where(inArray(visitTreatmentMedications.visitId, ids))
      .orderBy(asc(visitTreatmentMedications.position)),
    opts.attachments
      ? db
          .select(opts.attachments === 'withUrl' ? getTableColumns(visitAttachments) : fileMeta)
          .from(visitAttachments)
          .where(inArray(visitAttachments.visitId, ids))
          .orderBy(asc(visitAttachments.position))
      : Promise.resolve([] as AttachmentMeta[]),
    opts.links
      ? db.select({ visitId: visitPrescriptions.visitId, ref: visitPrescriptions.prescriptionId }).from(visitPrescriptions).where(inArray(visitPrescriptions.visitId, ids)).orderBy(asc(visitPrescriptions.prescriptionId))
      : none,
    opts.links
      ? db.select({ visitId: visitLabResults.visitId, ref: visitLabResults.labResultId }).from(visitLabResults).where(inArray(visitLabResults.visitId, ids)).orderBy(asc(visitLabResults.labResultId))
      : none,
    opts.links ? db.select({ visitId: visitImaging.visitId, ref: visitImaging.imagingId }).from(visitImaging).where(inArray(visitImaging.visitId, ids)).orderBy(asc(visitImaging.imagingId)) : none,
    opts.links
      ? db.select({ visitId: visitProcedures.visitId, ref: visitProcedures.procedureId }).from(visitProcedures).where(inArray(visitProcedures.visitId, ids)).orderBy(asc(visitProcedures.procedureId))
      : none,
  ]);
  for (const d of dx) byId.get(d.visitId)?.diagnoses.push(d);
  for (const m of meds) byId.get(m.visitId)?.medications.push(m);
  for (const f of files) byId.get(f.visitId)?.attachments?.push(f);
  for (const r of rx) byId.get(r.visitId)?.prescriptions?.push(r.ref);
  for (const r of labs) byId.get(r.visitId)?.labsOrdered?.push(r.ref);
  for (const r of img) byId.get(r.visitId)?.imagingOrdered?.push(r.ref);
  for (const r of procs) byId.get(r.visitId)?.proceduresPerformed?.push(r.ref);
  return byId;
}

/** Rows to lean docs, with their child lists. */
export async function visitDocs(rows: VisitRow[], opts: LoadOptions = {}, db: DbOrTx = getDb()): Promise<VisitDoc[]> {
  const children = await loadChildren(rows.map((r) => r.id), opts, db);
  return rows.map((r) => visitDoc(r, children.get(r.id)));
}

// ── Populating ───────────────────────────────────────────────────────────────────────────

type PatientField = 'firstName' | 'lastName' | 'patientCode' | 'email' | 'phone' | 'dateOfBirth' | 'sex' | 'allergies';

type PopulateOptions = {
  /** Patient fields (default firstName lastName patientCode). */
  patientFields?: PatientField[];
  /** Provider fields (default name email); false leaves the id. */
  providerFields?: ('name' | 'email')[] | false;
};

/** Replaces the patient and provider ids with their records, as Mongoose's populate (patient null when not this clinic's). */
export async function populateVisits(tenantId: string, docs: VisitDoc[], opts: PopulateOptions = {}, db: DbOrTx = getDb()): Promise<VisitDoc[]> {
  if (!docs.length) return docs;
  const patientIds = [...new Set(docs.map((d) => d.patient as string).filter(Boolean))];
  const providerFields = opts.providerFields === undefined ? (['name', 'email'] as const) : opts.providerFields;
  const providerIds = providerFields ? [...new Set(docs.map((d) => d.provider as string | undefined).filter((v): v is string => !!v))] : [];
  const fields = opts.patientFields ?? ['firstName', 'lastName', 'patientCode'];

  const [pts, provs] = await Promise.all([
    patientIds.length
      ? db
          .select({
            id: patients.id,
            firstName: patients.firstName,
            lastName: patients.lastName,
            patientCode: patients.patientCode,
            email: patients.email,
            phone: patients.phone,
            dateOfBirth: patients.dateOfBirth,
            sex: patients.sex,
            allergies: patients.allergies,
          })
          .from(patients)
          .where(patientInTenant(tenantId, inArray(patients.id, patientIds)))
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
  const providerMap = new Map(
    provs.map((u) => {
      const out: Record<string, unknown> = { _id: u.id };
      for (const f of providerFields || []) if (u[f] != null) out[f] = u[f];
      return [u.id, out];
    })
  );
  for (const doc of docs) {
    if (doc.patient) doc.patient = patientMap.get(doc.patient as string) ?? null;
    if (providerFields && doc.provider) doc.provider = providerMap.get(doc.provider as string) ?? null;
  }
  return docs;
}

/** Only these fields of a doc (and `_id`), as a Mongoose `.select()`. */
export function pickFields(doc: VisitDoc, fields: string[]): VisitDoc {
  const out: Record<string, unknown> = { _id: doc._id };
  for (const f of fields) if (doc[f] !== undefined) out[f] = doc[f];
  return out as VisitDoc;
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────

/** The stored row of one of this clinic's visits. */
export async function getVisitRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<VisitRow | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .select()
    .from(visits)
    .where(and(eq(visits.tenantId, tenantId), eq(visits.id, lower(id))));
  return row ?? null;
}

/** Whether this clinic has the visit; optionally only the patient's, or in some statuses. */
export async function visitExists(
  tenantId: string,
  id: string,
  opts: { patientId?: string; statuses?: VisitStatus[] } = {},
  db: DbOrTx = getDb()
): Promise<boolean> {
  if (!isHexId(lower(id))) return false;
  if (opts.patientId !== undefined && !isHexId(lower(opts.patientId))) return false;
  const [row] = await db
    .select({ id: visits.id })
    .from(visits)
    .where(
      and(
        eq(visits.tenantId, tenantId),
        eq(visits.id, lower(id)),
        opts.patientId !== undefined ? eq(visits.patientId, lower(opts.patientId)) : undefined,
        opts.statuses ? inArray(visits.status, opts.statuses) : undefined
      )
    );
  return !!row;
}

/** One of this clinic's visits for the visit page: file metadata, linked order ids, patient and provider populated. */
export async function getVisit(
  tenantId: string,
  id: string,
  opts: PopulateOptions = { patientFields: ['firstName', 'lastName', 'patientCode', 'email', 'phone'] },
  db: DbOrTx = getDb()
): Promise<VisitDoc | null> {
  const row = await getVisitRow(tenantId, id, db);
  if (!row) return null;
  const [doc] = await visitDocs([row], { attachments: true, links: true }, db);
  await populateVisits(tenantId, [doc], opts, db);
  return doc;
}

export type VisitListQuery = {
  patientId?: string;
  providerId?: string;
  status?: VisitStatus;
  visitType?: string;
  /** Exact ICD-10 code on any of the visit's diagnoses. */
  diagnosis?: string;
  /** Visit code, or the name / code / phone of a patient of this clinic. */
  search?: string;
  dateFrom?: Date;
  dateTo?: Date;
};

function listFilter(tenantId: string, q: VisitListQuery): SQL {
  const where: (SQL | undefined)[] = [eq(visits.tenantId, tenantId)];
  if (q.patientId) where.push(eq(visits.patientId, lower(q.patientId)));
  if (q.providerId) where.push(eq(visits.providerId, lower(q.providerId)));
  if (q.status) where.push(eq(visits.status, q.status));
  if (q.visitType && (VISIT_TYPES as readonly string[]).includes(q.visitType)) where.push(eq(visits.visitType, q.visitType as VisitRow['visitType']));
  if (q.diagnosis) {
    where.push(
      sql`exists (select 1 from ${visitDiagnoses} vd where vd.visit_id = ${sql.raw('"visits"."id"')} and vd.code = ${q.diagnosis})`
    );
  }
  if (q.dateFrom) where.push(gte(visits.date, q.dateFrom));
  if (q.dateTo) where.push(lte(visits.date, q.dateTo));
  if (q.search) {
    const text = q.search.slice(0, 100);
    const pattern = likeText(text);
    const words = text.split(/\s+/).filter(Boolean);
    const name =
      words.length > 1
        ? and(...words.map((w) => or(ilike(patients.firstName, likeText(w)), ilike(patients.lastName, likeText(w)))))
        : or(ilike(patients.firstName, pattern), ilike(patients.lastName, pattern));
    const matching = getDb()
      .select({ id: patients.id })
      .from(patients)
      .where(patientInTenant(tenantId, or(ilike(patients.patientCode, pattern), ilike(patients.phone, pattern), name)));
    where.push(or(ilike(visits.visitCode, pattern), inArray(visits.patientId, matching)));
  }
  return and(...where)!;
}

/**
 * This clinic's visits with patient (firstName lastName patientCode) and provider (name email)
 * populated. Paged (`offset` given): ordered open, draft, closed, cancelled, then newest, with the
 * total. Otherwise the newest `limit`.
 */
export async function listVisits(
  tenantId: string,
  q: VisitListQuery,
  page: { limit: number; offset?: number },
  db: DbOrTx = getDb()
): Promise<{ rows: VisitDoc[]; total?: number }> {
  const where = listFilter(tenantId, q);
  const rank = sql`array_position(${sql.param(STATUS_RANK)}::text[], ${visits.status})`;
  const paged = page.offset !== undefined;
  const [rows, total] = await Promise.all([
    db
      .select()
      .from(visits)
      .where(where)
      .orderBy(...(paged ? [asc(rank)] : []), desc(visits.date), desc(visits.id))
      .limit(page.limit)
      .offset(page.offset ?? 0),
    paged ? db.select({ n: count() }).from(visits).where(where).then(([r]) => r?.n ?? 0) : Promise.resolve(undefined),
  ]);
  const docs = await visitDocs(rows, { attachments: true, links: true }, db);
  await populateVisits(tenantId, docs, {}, db);
  return { rows: docs, total };
}

export type PatientVisitsQuery = {
  /** Leave out visits in these statuses. */
  statusNotIn?: VisitStatus[];
  /** Only visits with vital signs. */
  withVitals?: boolean;
  /** Leave out this visit. */
  excludeId?: string;
  /** Only visits dated on or before. */
  onOrBefore?: Date;
  /** Only visits dated on or after. */
  onOrAfter?: Date;
  /** Oldest first instead. */
  oldestFirst?: boolean;
  limit?: number;
};

/** A patient's visits at this clinic, newest first unless `oldestFirst` (no files or order links). */
export async function patientVisits(tenantId: string, patientId: string, q: PatientVisitsQuery = {}, db: DbOrTx = getDb()): Promise<VisitDoc[]> {
  const where: (SQL | undefined)[] = [eq(visits.tenantId, tenantId), eq(visits.patientId, lower(patientId))];
  if (q.statusNotIn?.length) where.push(notInArray(visits.status, q.statusNotIn));
  if (q.withVitals) where.push(isNotNull(visits.vitals));
  if (q.excludeId && isHexId(lower(q.excludeId))) where.push(ne(visits.id, lower(q.excludeId)));
  if (q.onOrBefore) where.push(lte(visits.date, q.onOrBefore));
  if (q.onOrAfter) where.push(gte(visits.date, q.onOrAfter));
  const base = db
    .select()
    .from(visits)
    .where(and(...where))
    .orderBy(...(q.oldestFirst ? [asc(visits.date), asc(visits.id)] : [desc(visits.date), desc(visits.id)]));
  const rows = q.limit ? await base.limit(q.limit) : await base;
  return visitDocs(rows, {}, db);
}

export async function countPatientVisits(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(visits)
    .where(and(eq(visits.tenantId, tenantId), eq(visits.patientId, lower(patientId))));
  return row?.n ?? 0;
}

/** Visits the clinic created since `since` (the monthly plan limit). */
export async function countVisitsCreated(tenantId: string, since: Date, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(visits)
    .where(and(eq(visits.tenantId, tenantId), gte(visits.createdAt, since)));
  return row?.n ?? 0;
}

/** Every visit of the patient at this clinic, with files and order links, oldest first (patient export). */
export async function exportPatientVisits(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<VisitDoc[]> {
  const rows = await db
    .select()
    .from(visits)
    .where(and(eq(visits.tenantId, tenantId), eq(visits.patientId, lower(patientId))))
    .orderBy(asc(visits.createdAt), asc(visits.id));
  return visitDocs(rows, { attachments: 'withUrl', links: true }, db);
}

/** The visit's own lists of linked prescriptions and lab tests (they may also link back by their `visit`). */
export async function visitOrderLinks(visitId: string, db: DbOrTx = getDb()): Promise<{ prescriptions: string[]; labs: string[] }> {
  const [rx, labs] = await Promise.all([
    db.select({ id: visitPrescriptions.prescriptionId }).from(visitPrescriptions).where(eq(visitPrescriptions.visitId, visitId)),
    db.select({ id: visitLabResults.labResultId }).from(visitLabResults).where(eq(visitLabResults.visitId, visitId)),
  ]);
  return { prescriptions: rx.map((r) => r.id), labs: labs.map((r) => r.id) };
}

/** Visits whose follow-up falls in [start, end] and hasn't been reminded, patient and provider populated. */
export async function followUpsDue(tenantId: string, start: Date, end: Date, limit = 500, db: DbOrTx = getDb()): Promise<VisitDoc[]> {
  const rows = await db
    .select()
    .from(visits)
    .where(
      and(
        eq(visits.tenantId, tenantId),
        gte(visits.followUpDate, start),
        lte(visits.followUpDate, end),
        eq(visits.followUpReminderSent, false),
        ne(visits.status, 'cancelled')
      )
    )
    .orderBy(asc(visits.followUpDate), asc(visits.id))
    .limit(limit);
  const docs = await visitDocs(rows, { attachments: true, links: true }, db);
  return populateVisits(tenantId, docs, { patientFields: ['firstName', 'lastName', 'email', 'phone'] }, db);
}

/**
 * The visits list at a glance: notes by status (all time), visits per clinic-local day since
 * `from30`, and the six commonest diagnosis codes since `from90` (cancelled visits left out of both).
 */
export async function visitInsights(
  tenantId: string,
  opts: { providerId?: string; tz: string; from30: Date; from90: Date },
  db: DbOrTx = getDb()
): Promise<{ status: Record<string, number>; perDay: Map<string, number>; diagnoses: { code: string; description: string; count: number }[] }> {
  const scope = and(eq(visits.tenantId, tenantId), opts.providerId ? eq(visits.providerId, lower(opts.providerId)) : undefined);
  const day = sql<string>`to_char(${visits.date} at time zone ${opts.tz}, 'YYYY-MM-DD')`;
  const [statusRows, dayRows, dxRows] = await Promise.all([
    db.select({ status: visits.status, n: count() }).from(visits).where(scope).groupBy(visits.status),
    db
      .select({ day, n: count() })
      .from(visits)
      .where(and(scope, gte(visits.date, opts.from30), ne(visits.status, 'cancelled')))
      // By position: the day expression carries the zone as a bound parameter, so a repeat wouldn't match it.
      .groupBy(sql`1`),
    // The description is the one on the earliest such diagnosis, as Mongo's $first gave it in natural order.
    db
      .select({
        code: visitDiagnoses.code,
        description: sql<string | null>`(array_agg(${visitDiagnoses.description} order by ${visits.createdAt}, ${visitDiagnoses.position}))[1]`,
        n: count(),
      })
      .from(visitDiagnoses)
      .innerJoin(visits, eq(visits.id, visitDiagnoses.visitId))
      .where(and(scope, gte(visits.date, opts.from90), ne(visits.status, 'cancelled'), isNotNull(visitDiagnoses.code), ne(visitDiagnoses.code, '')))
      .groupBy(visitDiagnoses.code)
      .orderBy(desc(count()), asc(visitDiagnoses.code))
      .limit(6),
  ]);
  return {
    status: Object.fromEntries(statusRows.map((r) => [r.status, r.n])),
    perDay: new Map(dayRows.map((r) => [r.day, r.n])),
    diagnoses: dxRows.map((r) => ({ code: r.code!, description: r.description || '', count: r.n })),
  };
}

/** The patient's newest open visit dated from `since` on (the one a queue entry started). */
export async function openVisitSince(tenantId: string, patientId: string, since: Date, db: DbOrTx = getDb()): Promise<string | null> {
  const [row] = await db
    .select({ id: visits.id })
    .from(visits)
    .where(and(eq(visits.tenantId, tenantId), eq(visits.patientId, lower(patientId)), eq(visits.status, 'open'), gte(visits.date, since)))
    .orderBy(desc(visits.date))
    .limit(1);
  return row?.id ?? null;
}

/** Whether the patient had a visit at this clinic within [start, end]. */
export async function hadVisitBetween(tenantId: string, patientId: string, start: Date, end: Date, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db
    .select({ id: visits.id })
    .from(visits)
    .where(and(eq(visits.tenantId, tenantId), eq(visits.patientId, lower(patientId)), gte(visits.date, start), lte(visits.date, end)))
    .limit(1);
  return !!row;
}

// ── Codes ────────────────────────────────────────────────────────────────────────────────

/** VISIT-000123 (counter key 'visit'). */
export async function nextVisitCode(tenantId: string, db: DbOrTx = getDb()): Promise<string> {
  const tid = lower(String(tenantId));
  const seq = await nextSequence(
    tid,
    'visit',
    async () => {
      const [row] = await db
        .select({ max: sql<number | null>`max(substring(${visits.visitCode} from 7)::int)` })
        .from(visits)
        .where(and(eq(visits.tenantId, tid), sql`${visits.visitCode} ~ '^VISIT-[0-9]+$'`));
      return Number(row?.max ?? 0);
    },
    db
  );
  return formatCode('VISIT', seq);
}

// ── Writing ──────────────────────────────────────────────────────────────────────────────

type DateIn = string | Date | null | undefined;
type NumIn = number | string | null | undefined;

/** The visit fields staff send (lib/visit-schema.ts), after the route adds signature metadata. */
export type VisitInput = {
  patient?: string;
  date?: DateIn;
  provider?: string;
  visitType?: VisitRow['visitType'];
  chiefComplaint?: string;
  historyOfPresentIllness?: string;
  admittingImpression?: string;
  vitals?: Record<string, NumIn>;
  physicalExam?: Record<string, string | null>;
  diagnoses?: { code?: string; description?: string; primary?: boolean }[];
  assessment?: string;
  plan?: string;
  soapNotes?: Partial<Record<'subjective' | 'objective' | 'assessment' | 'plan', string>>;
  treatmentPlan?: {
    medications?: { name: string; dosage?: string; frequency?: string; duration?: string; quantity?: number; instructions?: string }[];
    procedures?: { name: string; description?: string; scheduledDate?: DateIn }[];
    lifestyle?: { category?: string; instructions?: string }[];
    followUp?: { date?: DateIn; instructions?: string };
  };
  digitalSignature?: { providerName?: string; signatureData?: string; providerId?: string; signedAt?: Date; ipAddress?: string };
  prescriptions?: string[];
  labsOrdered?: string[];
  imagingOrdered?: string[];
  proceduresPerformed?: string[];
  notes?: string;
  followUpDate?: DateIn;
  status?: VisitStatus;
  archived?: boolean;
  /** Server-set: who last wrote the clinical content. */
  contentAuthor?: string;
};

function toDate(v: DateIn): Date | null {
  if (v === null || v === undefined || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) throw new VisitInputError();
  return d;
}

const VITAL_NUMBERS = ['hr', 'rr', 'tempC', 'spo2', 'heightCm', 'weightKg', 'bmi'] as const;
const EXAM_KEYS = [
  'general', 'headEent', 'heent', 'chest', 'lungs', 'cardiovascular', 'abdomen', 'extremities', 'neuro',
  'neurological', 'skin', 'lymphNotes', 'breast', 'rectum', 'genitalia', 'musculoskeletal', 'other',
] as const;
const SOAP_KEYS = ['subjective', 'objective', 'assessment', 'plan'] as const;

/** An object holding only the given keys with a value; null when none (Mongoose's minimize dropped empty objects). */
function knownKeys<K extends string>(input: Record<string, unknown> | undefined, keys: readonly K[], cast: (v: unknown) => unknown): Partial<Record<K, unknown>> | null {
  const out: Partial<Record<K, unknown>> = {};
  for (const k of keys) {
    const v = input?.[k];
    if (v === null || v === undefined) continue;
    const c = cast(v);
    if (c !== null && c !== undefined) out[k] = c;
  }
  return Object.keys(out).length ? out : null;
}

/** Vital signs as Mongoose cast them: numbers from strings, '' as nothing, anything else a 400. */
export function castVitals(input: Record<string, NumIn> | undefined): Record<string, unknown> | null {
  if (!input) return null;
  const out: Record<string, unknown> = {};
  if (input.bp !== null && input.bp !== undefined) out.bp = String(input.bp);
  for (const k of VITAL_NUMBERS) {
    const v = input[k];
    if (v === null || v === undefined || v === '') continue;
    const n = typeof v === 'number' ? v : Number(String(v).trim());
    if (!Number.isFinite(n)) throw new VisitInputError();
    out[k] = n;
  }
  return Object.keys(out).length ? out : null;
}

/** Only the signature's present parts; none means no signature; some means all three are required (the Mongoose validate hook). */
function castSignature(sig: VisitInput['digitalSignature']): VisitRow['digitalSignature'] {
  if (!sig) return null;
  const name = sig.providerName?.trim() ? sig.providerName : undefined;
  const data = sig.signatureData?.trim() ? sig.signatureData : undefined;
  const providerId = sig.providerId || undefined;
  if (!name && !data && !providerId) return null;
  if (!name || !data || !providerId) throw new VisitInputError();
  return compact({
    providerName: name,
    providerId: lower(providerId),
    signatureData: data,
    signedAt: (sig.signedAt ?? new Date()).toISOString(),
    ipAddress: sig.ipAddress,
  }) as VisitRow['digitalSignature'];
}

type VisitColumns = Partial<typeof visits.$inferInsert>;

/** Column values for the fields present in `input` (a nested object replaces the stored one whole, as Mongo's $set did). */
function visitValues(input: VisitInput): VisitColumns {
  const v: VisitColumns = {};
  const has = (k: keyof VisitInput) => input[k] !== undefined;
  if (has('patient')) v.patientId = lower(input.patient!);
  if (has('date')) {
    const d = toDate(input.date);
    if (d) v.date = d; // a cleared date keeps the stored one (the column is required)
  }
  if (has('provider')) v.providerId = lower(input.provider!);
  if (has('contentAuthor')) v.contentAuthorId = lower(input.contentAuthor!);
  if (has('visitType')) v.visitType = input.visitType;
  if (has('chiefComplaint')) v.chiefComplaint = input.chiefComplaint;
  if (has('historyOfPresentIllness')) v.historyOfPresentIllness = input.historyOfPresentIllness;
  if (has('admittingImpression')) v.admittingImpression = input.admittingImpression;
  if (has('vitals')) v.vitals = castVitals(input.vitals);
  if (has('physicalExam')) v.physicalExam = knownKeys(input.physicalExam, EXAM_KEYS, String) as VisitRow['physicalExam'];
  if (has('assessment')) v.assessment = input.assessment;
  if (has('plan')) v.plan = input.plan;
  if (has('soapNotes')) v.soapNotes = knownKeys(input.soapNotes, SOAP_KEYS, String) as VisitRow['soapNotes'];
  if (has('treatmentPlan')) {
    const tp = input.treatmentPlan!;
    v.treatmentPlanProcedures = (tp.procedures ?? []).map((p) =>
      compact({ _id: newId(), name: p.name, description: p.description, scheduledDate: toDate(p.scheduledDate)?.toISOString() })
    ) as VisitRow['treatmentPlanProcedures'];
    v.treatmentPlanLifestyle = (tp.lifestyle ?? []).map((l) => compact({ _id: newId(), category: l.category, instructions: l.instructions }));
    v.treatmentPlanFollowUpDate = toDate(tp.followUp?.date);
    v.treatmentPlanFollowUpInstructions = tp.followUp?.instructions ?? null;
    v.treatmentPlanFollowUpReminderSent = false;
  }
  if (has('digitalSignature')) v.digitalSignature = castSignature(input.digitalSignature);
  if (has('notes')) v.notes = input.notes;
  if (has('followUpDate')) v.followUpDate = toDate(input.followUpDate);
  if (has('status')) v.status = input.status;
  if (has('archived')) v.archived = input.archived;
  return v;
}

/** Replaces the child lists present in `input`. Linked orders are kept only when they are this clinic's. */
async function writeChildren(tx: DbOrTx, tenantId: string, visitId: string, input: VisitInput, replace: boolean): Promise<void> {
  if (input.diagnoses !== undefined) {
    if (replace) await tx.delete(visitDiagnoses).where(eq(visitDiagnoses.visitId, visitId));
    if (input.diagnoses.length) {
      await tx.insert(visitDiagnoses).values(
        input.diagnoses.map((d, position) => ({
          id: newId(),
          visitId,
          position,
          code: d.code ?? null,
          description: d.description ?? null,
          primary: d.primary ?? false,
        }))
      );
    }
  }
  const meds = input.treatmentPlan !== undefined ? input.treatmentPlan.medications ?? [] : undefined;
  if (meds !== undefined) {
    if (replace) await tx.delete(visitTreatmentMedications).where(eq(visitTreatmentMedications.visitId, visitId));
    if (meds.length) {
      await tx.insert(visitTreatmentMedications).values(
        meds.map((m, position) => ({
          id: newId(),
          visitId,
          position,
          name: m.name,
          dosage: m.dosage ?? null,
          frequency: m.frequency ?? null,
          duration: m.duration ?? null,
          quantity: m.quantity ?? null,
          instructions: m.instructions ?? null,
        }))
      );
    }
  }
  const links = [
    { ids: input.prescriptions, join: visitPrescriptions, col: 'prescription_id', target: prescriptions },
    { ids: input.labsOrdered, join: visitLabResults, col: 'lab_result_id', target: labResults },
    { ids: input.imagingOrdered, join: visitImaging, col: 'imaging_id', target: imaging },
    { ids: input.proceduresPerformed, join: visitProcedures, col: 'procedure_id', target: procedures },
  ] as const;
  for (const { ids, join, col, target } of links) {
    if (ids === undefined) continue;
    if (replace) await tx.delete(join).where(eq(join.visitId, visitId));
    const wanted = [...new Set(ids.map(lower))].filter(isHexId);
    if (!wanted.length) continue;
    await tx.execute(sql`
      insert into ${join} (visit_id, ${sql.raw(col)})
      select ${visitId}, t.id from ${target} t
      where t.id = any(${sql.param(wanted)}::char(24)[]) and t.tenant_id = ${tenantId}
      on conflict do nothing`);
  }
}

/** Create a visit with its code; `input.patient` must already be checked as this clinic's. */
export async function createVisit(
  tenantId: string,
  input: VisitInput & { patient: string; provider: string; contentAuthor: string },
  db: DbOrTx = getDb()
): Promise<VisitRow> {
  const values = visitValues(input);
  return db.transaction(async (tx) => {
    const visitCode = await nextVisitCode(tenantId, tx);
    const [row] = await tx
      .insert(visits)
      .values({ ...values, id: newId(), tenantId, visitCode, patientId: values.patientId! })
      .returning();
    await writeChildren(tx, tenantId, row.id, input, false);
    return row;
  });
}

/** Update one of this clinic's visits; null when it isn't. `before` is its status when the write began. */
export async function updateVisit(
  tenantId: string,
  id: string,
  input: VisitInput,
  db: DbOrTx = getDb()
): Promise<{ before: VisitStatus; row: VisitRow } | null> {
  if (!isHexId(lower(id))) return null;
  const values = visitValues(input);
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ status: visits.status })
      .from(visits)
      .where(and(eq(visits.tenantId, tenantId), eq(visits.id, lower(id))))
      .for('update');
    if (!current) return null;
    const [row] = await tx
      .update(visits)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(visits.id, lower(id)))
      .returning();
    await writeChildren(tx, tenantId, row.id, input, true);
    return { before: current.status, row };
  });
}

/**
 * Delete one of this clinic's visits (its lists go with it). A queue entry that points at it lets
 * go of it. 'missing' when it isn't the clinic's; 'has-records' when a prescription, lab test,
 * invoice or other record still points at it (Mongo deleted it anyway and left them dangling).
 */
export async function deleteVisit(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<'deleted' | 'missing' | 'has-records'> {
  if (!isHexId(lower(id))) return 'missing';
  try {
    return await db.transaction(async (tx) => {
      await tx
        .update(queues)
        .set({ visitId: null, updatedAt: new Date() })
        .where(and(eq(queues.tenantId, tenantId), eq(queues.visitId, lower(id))));
      const rows = await tx
        .delete(visits)
        .where(and(eq(visits.tenantId, tenantId), eq(visits.id, lower(id))))
        .returning({ id: visits.id });
      return rows.length ? 'deleted' : 'missing';
    });
  } catch (error) {
    if (pgError(error)?.code === FOREIGN_KEY_VIOLATION) return 'has-records';
    throw error;
  }
}

// ── Files ────────────────────────────────────────────────────────────────────────────────

/** Bytes of files on the visit, for the inline-storage budget. */
export async function visitAttachmentBytes(visitId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`coalesce(sum(${visitAttachments.size}), 0)`.mapWith(Number) })
    .from(visitAttachments)
    .where(eq(visitAttachments.visitId, lower(visitId)));
  return row?.n ?? 0;
}

/**
 * Attach a file to one of this clinic's visits, after its current files. False when the visit
 * isn't the clinic's. The visit row is locked so parallel uploads get distinct positions.
 */
export async function addVisitAttachment(
  tenantId: string,
  visitId: string,
  file: { filename: string; contentType: string; size: number; url: string; notes?: string; uploadedById?: string | null },
  db: DbOrTx = getDb()
): Promise<boolean> {
  if (!isHexId(lower(visitId))) return false;
  return db.transaction(async (tx) => {
    const [visit] = await tx
      .select({ id: visits.id })
      .from(visits)
      .where(and(eq(visits.tenantId, tenantId), eq(visits.id, lower(visitId))))
      .for('update');
    if (!visit) return false;
    const [{ next }] = await tx
      .select({ next: sql<number>`coalesce(max(${visitAttachments.position}) + 1, 0)`.mapWith(Number) })
      .from(visitAttachments)
      .where(eq(visitAttachments.visitId, visit.id));
    await tx.insert(visitAttachments).values({
      id: newId(),
      visitId: visit.id,
      position: next,
      filename: file.filename,
      contentType: file.contentType,
      size: file.size,
      url: file.url,
      notes: file.notes ?? null,
      uploadedById: file.uploadedById && isHexId(lower(file.uploadedById)) ? lower(file.uploadedById) : null,
      tenantId,
      uploadDate: new Date(),
    });
    await tx.update(visits).set({ updatedAt: new Date() }).where(eq(visits.id, visit.id));
    return true;
  });
}

/** One file of one of this clinic's visits, with its contents, and the visit's patient. */
export async function getVisitAttachment(
  tenantId: string,
  visitId: string,
  fileId: string,
  db: DbOrTx = getDb()
): Promise<{ patientId: string; file: { filename: string; contentType: string | null; url: string | null } } | null> {
  if (!isHexId(lower(visitId)) || !isHexId(lower(fileId))) return null;
  const [row] = await db
    .select({ patientId: visits.patientId, filename: visitAttachments.filename, contentType: visitAttachments.contentType, url: visitAttachments.url })
    .from(visitAttachments)
    .innerJoin(visits, eq(visits.id, visitAttachments.visitId))
    .where(and(eq(visits.tenantId, tenantId), eq(visits.id, lower(visitId)), eq(visitAttachments.id, lower(fileId))));
  if (!row) return null;
  return { patientId: row.patientId, file: { filename: row.filename, contentType: row.contentType, url: row.url } };
}

// ── Follow-up reminders ──────────────────────────────────────────────────────────────────

/** Claim the visit's follow-up reminder before sending; false when it was sent or another run holds it. */
export async function claimFollowUpReminder(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(visits)
    .set({ followUpReminderClaimedAt: new Date() })
    .where(
      and(
        eq(visits.tenantId, tenantId),
        eq(visits.id, lower(id)),
        eq(visits.followUpReminderSent, false),
        claimFree(visits.followUpReminderClaimedAt)
      )
    )
    .returning({ id: visits.id });
  return rows.length === 1;
}

/** The follow-up reminder went out (`sent`), or give the claim back so a later run tries again. */
export async function settleFollowUpReminder(tenantId: string, id: string, sent: boolean, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(visits)
    .set(sent ? { followUpReminderSent: true, followUpReminderClaimedAt: null } : { followUpReminderClaimedAt: null })
    .where(and(eq(visits.tenantId, tenantId), eq(visits.id, lower(id))));
}

// ── Follow-up appointments ───────────────────────────────────────────────────────────────

/** Closed visits with a follow-up from `from` on and no follow-up appointment yet, soonest first. */
export async function visitsNeedingFollowUpBooking(tenantId: string, from: Date, limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const rows = await db
    .select({ id: visits.id })
    .from(visits)
    .where(
      and(
        eq(visits.tenantId, tenantId),
        eq(visits.status, 'closed'),
        gte(visits.followUpDate, from),
        isNull(visits.followUpAppointmentId)
      )
    )
    .orderBy(asc(visits.followUpDate), asc(visits.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

export type FollowUpBooking =
  | { outcome: 'already-booked' }
  | { outcome: 'existing'; appointmentId: string }
  | { outcome: 'created'; appointment: AppointmentRow };

/**
 * Book the visit's follow-up, in one transaction with the visit row locked so two runs can't
 * both book: when it already has one, nothing; when the patient already has an open appointment
 * at the clinic on [dayStart, dayEnd], that one is linked; otherwise a new one is made from
 * `appointment` (with the next code, and the provider's doctor profile as its doctor) and linked.
 */
export async function bookFollowUpAppointment(
  tenantId: string,
  visitId: string,
  dayStart: Date,
  dayEnd: Date,
  appointment: Omit<AppointmentValues, 'patientId' | 'doctorId' | 'providerId' | 'appointmentCode'>,
  db: DbOrTx = getDb()
): Promise<FollowUpBooking | null> {
  return db.transaction(async (tx) => {
    const [visit] = await tx
      .select({ id: visits.id, patientId: visits.patientId, providerId: visits.providerId, linked: visits.followUpAppointmentId })
      .from(visits)
      .where(and(eq(visits.tenantId, tenantId), eq(visits.id, lower(visitId))))
      .for('update');
    if (!visit) return null;
    if (visit.linked) return { outcome: 'already-booked' };

    const link = (appointmentId: string) =>
      tx.update(visits).set({ followUpAppointmentId: appointmentId, updatedAt: new Date() }).where(eq(visits.id, visit.id));

    const [existing] = await tx
      .select({ id: appointments.id })
      .from(appointments)
      .where(
        and(
          eq(appointments.tenantId, tenantId),
          eq(appointments.patientId, visit.patientId),
          gte(appointments.appointmentDate, dayStart),
          lte(appointments.appointmentDate, dayEnd),
          inArray(appointments.status, ACTIVE_STATUSES)
        )
      )
      .limit(1);
    if (existing) {
      await link(existing.id);
      return { outcome: 'existing', appointmentId: existing.id };
    }

    const [provider] = visit.providerId
      ? await tx.select({ doctorId: users.doctorProfileId }).from(users).where(eq(users.id, visit.providerId))
      : [];
    const row = await createAppointment(
      tenantId,
      {
        ...appointment,
        patientId: visit.patientId,
        doctorId: provider?.doctorId ?? null,
        providerId: visit.providerId,
        appointmentCode: await nextAppointmentCode(tenantId, tx),
      },
      tx
    );
    await link(row.id);
    return { outcome: 'created', appointment: row };
  });
}

/** A visit of this clinic, or with no clinic when `tenantId` is null (a seal's document), with its linked order ids; unpopulated. */
export async function getVisitForSeal(tenantId: string | null, id: string, db: DbOrTx = getDb()): Promise<VisitDoc | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .select()
    .from(visits)
    .where(and(eq(visits.id, lower(id)), tenantId ? eq(visits.tenantId, tenantId) : isNull(visits.tenantId)));
  if (!row) return null;
  const [doc] = await visitDocs([row], { links: true }, db);
  return doc;
}

/** This clinic's visits in a status dated in [from, to], oldest first, patient (firstName lastName) populated. */
export async function visitsInStatusBetween(
  tenantId: string,
  status: VisitStatus,
  from: Date,
  to: Date,
  limit: number,
  db: DbOrTx = getDb()
): Promise<VisitDoc[]> {
  const rows = await db
    .select()
    .from(visits)
    .where(and(eq(visits.tenantId, tenantId), eq(visits.status, status), gte(visits.date, from), lte(visits.date, to)))
    .orderBy(asc(visits.date), asc(visits.id))
    .limit(limit);
  return populateVisits(tenantId, await visitDocs(rows, {}, db), { patientFields: ['firstName', 'lastName'], providerFields: false }, db);
}

/** How many visits at this clinic name one of these ids as provider. */
export async function countVisitsByProviders(tenantId: string, providerIds: string[], db: DbOrTx = getDb()): Promise<number> {
  const ids = [...new Set(providerIds.map(lower).filter(isHexId))];
  if (!ids.length) return 0;
  const [row] = await db
    .select({ n: count() })
    .from(visits)
    .where(and(eq(visits.tenantId, tenantId), inArray(visits.providerId, ids)));
  return row?.n ?? 0;
}

/** The type of each of this clinic's procedures among these ids (pricing a visit's procedures). */
export async function procedureTypes(tenantId: string, ids: string[], db: DbOrTx = getDb()): Promise<{ type?: string }[]> {
  const valid = [...new Set(ids.map((id) => lower(String(id))).filter(isHexId))];
  if (!valid.length) return [];
  const rows = await db
    .select({ type: procedures.type })
    .from(procedures)
    .where(and(eq(procedures.tenantId, tenantId), inArray(procedures.id, valid)));
  return rows.map((r) => (r.type ? { type: r.type } : {}));
}
