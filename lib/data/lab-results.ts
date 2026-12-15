import 'server-only';

import { and, asc, count, desc, eq, getTableColumns, gt, gte, ilike, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { nextSequence, formatCode } from '@/lib/db/counters';
import { patientInTenant } from '@/lib/db/scope';
import { likeText } from '@/lib/db/search';
import { claimFree } from '@/lib/db/claims';
import { labResultAttachments, labResults, patients, users, visitLabResults, visits } from '@/lib/db/schema';
import { visitDocs } from '@/lib/data/visits';

/**
 * Lab results (Postgres). Replaces models/LabResult for the staff lab routes, the lab request
 * form and its seal, the lab automations and the lab blocks of the visit and patient pages.
 *
 * API shape: what Mongoose `.lean()` gave. `_id`; the refs under their Mongo names (`patient`,
 * `visit`, `orderedBy`, `receivedBy`, `performedBy`, `reviewedBy`); the flattened `request_*`
 * columns as `request`, and the `third_party_*` columns as `thirdPartyLab` (left out when no lab
 * is set, and never with its API key). A null column is left out. File contents
 * (`attachments[].url`) only come with `attachments: 'withUrl'`.
 */

export type LabRow = typeof labResults.$inferSelect;
export type LabStatus = LabRow['status'];
export type LabDoc = Record<string, any> & { _id: string; status: LabStatus };

export const OPEN_LAB_STATUSES: LabStatus[] = ['ordered', 'in-progress'];

const lower = (id: string) => id.toLowerCase();
const hexIds = (ids: unknown[]) => [...new Set(ids.map((id) => lower(String(id ?? ''))).filter(isHexId))];

function compact(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

// ── Shape ────────────────────────────────────────────────────────────────────────────────

type AttachmentMeta = Omit<typeof labResultAttachments.$inferSelect, 'url'> & { url?: string | null };

/** The lean API shape of a row (attachments when loaded). */
export function labDoc(row: LabRow, attachments?: AttachmentMeta[]): LabDoc {
  const thirdPartyLab = row.thirdPartyLabName
    ? compact({
        labName: row.thirdPartyLabName,
        labId: row.thirdPartyLabId,
        labCode: row.thirdPartyLabCode,
        integrationType: row.thirdPartyIntegrationType,
        apiEndpoint: row.thirdPartyApiEndpoint,
        externalRequestId: row.thirdPartyExternalRequestId,
        externalResultId: row.thirdPartyExternalResultId,
        status: row.thirdPartyStatus,
        sentAt: row.thirdPartySentAt,
        receivedAt: row.thirdPartyReceivedAt,
        errorMessage: row.thirdPartyErrorMessage,
      })
    : null;
  const doc = compact({
    _id: row.id,
    tenantId: row.tenantId,
    visit: row.visitId,
    patient: row.patientId,
    orderedBy: row.orderedById,
    orderDate: row.orderDate,
    requestCode: row.requestCode,
    orderCode: row.orderCode,
    request: compact({
      testType: row.requestTestType,
      testCode: row.requestTestCode,
      description: row.requestDescription,
      urgency: row.requestUrgency,
      specialInstructions: row.requestSpecialInstructions,
      fastingRequired: row.requestFastingRequired,
      preparationNotes: row.requestPreparationNotes,
    }),
    thirdPartyLab,
    results: row.results,
    resultDate: row.resultDate,
    interpretation: row.interpretation,
    referenceRanges: row.referenceRanges,
    abnormalFlags: row.abnormalFlags,
    status: row.status,
    receivedBy: row.receivedById,
    receivedAt: row.receivedAt,
    performedBy: row.performedById,
    reviewedBy: row.reviewedById,
    reviewedAt: row.reviewedAt,
    awaitingReview: row.awaitingReview,
    resultsInNoticeAt: row.resultsInNoticeAt,
    notificationSent: row.notificationSent,
    notificationClaimedAt: row.notificationClaimedAt,
    notificationSentAt: row.notificationSentAt,
    notificationMethod: row.notificationMethod,
    notificationAttempts: row.notificationAttempts,
    notificationFailedAt: row.notificationFailedAt,
    archived: row.archived,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
  if (attachments) {
    doc.attachments = attachments.map(({ id, labResultId: _l, position: _p, uploadedById, ...a }) => compact({ _id: id, ...a, uploadedBy: uploadedById }));
  }
  return doc as LabDoc;
}

/** Some fields of a doc (as Mongoose `select` gave them), with only some of its request fields. */
export function labFields(doc: LabDoc, fields: string[], requestFields: string[] = []): LabDoc {
  const out: Record<string, unknown> = { _id: doc._id };
  for (const f of fields) if (doc[f] !== undefined) out[f] = doc[f];
  if (requestFields.length) {
    out.request = Object.fromEntries(requestFields.filter((k) => doc.request?.[k] !== undefined).map((k) => [k, doc.request[k]]));
  }
  return out as LabDoc;
}

/** Rows as docs; with `attachments`, their file metadata (`withUrl` adds the contents). */
export async function labDocs(rows: LabRow[], opts: { attachments?: boolean | 'withUrl' } = {}, db: DbOrTx = getDb()): Promise<LabDoc[]> {
  if (!opts.attachments || !rows.length) return rows.map((r) => labDoc(r));
  const { url: _url, ...meta } = getTableColumns(labResultAttachments);
  const files: AttachmentMeta[] = await db
    .select(opts.attachments === 'withUrl' ? getTableColumns(labResultAttachments) : meta)
    .from(labResultAttachments)
    .where(inArray(labResultAttachments.labResultId, rows.map((r) => r.id)))
    .orderBy(asc(labResultAttachments.position));
  const byLab = new Map<string, AttachmentMeta[]>(rows.map((r) => [r.id, []]));
  for (const f of files) byLab.get(f.labResultId)?.push(f);
  return rows.map((r) => labDoc(r, byLab.get(r.id)));
}

// ── Populating ───────────────────────────────────────────────────────────────────────────

export type LabPatientField = 'firstName' | 'lastName' | 'patientCode' | 'email' | 'phone' | 'dateOfBirth' | 'sex';
export type LabVisitField = 'visitCode' | 'date' | 'visitType' | 'diagnoses' | 'chiefComplaint' | 'soapNotes';
type UserKey = 'orderedBy' | 'receivedBy' | 'performedBy' | 'reviewedBy';

export type LabPopulateOptions = {
  /** Default firstName lastName patientCode email phone; false leaves the id. Only the clinic's patients. */
  patientFields?: LabPatientField[] | false;
  /** Default visitCode date; false leaves the id. Only the clinic's visits. */
  visitFields?: LabVisitField[] | false;
  /** Which staff refs get name and email (default orderedBy). */
  users?: UserKey[];
};

/**
 * Puts the patient, visit and staff in place of their ids, as Mongoose populate did: a patient
 * not at the clinic, or a visit of another clinic, becomes null. With a null `tenantId` (a seal's
 * document with no clinic) nothing is scoped.
 */
export async function populateLabs(tenantId: string | null, docs: LabDoc[], opts: LabPopulateOptions = {}, db: DbOrTx = getDb()): Promise<LabDoc[]> {
  if (!docs.length) return docs;
  const patientFields = opts.patientFields === undefined ? (['firstName', 'lastName', 'patientCode', 'email', 'phone'] as const) : opts.patientFields;
  const visitFields = opts.visitFields === undefined ? (['visitCode', 'date'] as const) : opts.visitFields;
  const userKeys = opts.users ?? ['orderedBy'];
  const ids = (key: string) => hexIds(docs.map((d) => d[key]).filter(Boolean));
  const patientIds = patientFields ? ids('patient') : [];
  const visitIds = visitFields ? ids('visit') : [];
  const userIds = hexIds(userKeys.flatMap((k) => docs.map((d) => d[k]).filter(Boolean)));

  const [pts, vs, us] = await Promise.all([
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
          })
          .from(patients)
          .where(tenantId ? patientInTenant(tenantId, inArray(patients.id, patientIds)) : inArray(patients.id, patientIds))
      : Promise.resolve([]),
    visitIds.length
      ? db
          .select()
          .from(visits)
          .where(tenantId ? and(eq(visits.tenantId, tenantId), inArray(visits.id, visitIds)) : inArray(visits.id, visitIds))
          .then((rows) => (visitFields && (visitFields as readonly string[]).includes('diagnoses') ? visitDocs(rows, {}, db) : rows.map((r) => ({ ...r, _id: r.id }))))
      : Promise.resolve([]),
    userIds.length ? db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, userIds)) : Promise.resolve([]),
  ]);

  const pick = (row: Record<string, unknown>, fields: readonly string[]) => {
    const out: Record<string, unknown> = { _id: row.id ?? row._id };
    for (const f of fields) if (row[f] != null) out[f] = row[f];
    return out;
  };
  const patientMap = new Map(pts.map((p) => [p.id, pick(p, patientFields || [])]));
  const visitMap = new Map((vs as Record<string, unknown>[]).map((v) => [String(v.id ?? v._id), pick(v, visitFields || [])]));
  const userMap = new Map(us.map((u) => [u.id, pick(u, ['name', 'email'])]));

  for (const doc of docs) {
    if (patientFields && doc.patient) doc.patient = patientMap.get(doc.patient) ?? null;
    if (visitFields && doc.visit) doc.visit = visitMap.get(doc.visit) ?? null;
    for (const k of userKeys) if (doc[k]) doc[k] = userMap.get(doc[k]) ?? null;
  }
  return docs;
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────

const tenantIs = (tenantId: string | null) => (tenantId ? eq(labResults.tenantId, tenantId) : isNull(labResults.tenantId));

export async function getLabRow(tenantId: string | null, id: string, db: DbOrTx = getDb()): Promise<LabRow | null> {
  if (!isHexId(lower(String(id)))) return null;
  const [row] = await db
    .select()
    .from(labResults)
    .where(and(tenantIs(tenantId), eq(labResults.id, lower(String(id)))));
  return row ?? null;
}

/** One of this clinic's lab results (`null` tenant: one with no clinic, a seal's document). */
export async function getLab(
  tenantId: string | null,
  id: string,
  opts: { populate?: LabPopulateOptions; attachments?: boolean | 'withUrl' } = {},
  db: DbOrTx = getDb()
): Promise<LabDoc | null> {
  const row = await getLabRow(tenantId, id, db);
  if (!row) return null;
  const [doc] = await labDocs([row], { attachments: opts.attachments }, db);
  if (opts.populate) await populateLabs(tenantId, [doc], opts.populate, db);
  return doc;
}

/** Whether this clinic has the lab result. */
export async function labExists(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  return !!(await getLabRow(tenantId, id, db));
}

const flagsCol = sql.raw('"lab_results"."abnormal_flags"');

/** SQL true when any abnormal flag is high or low. Flags that aren't an object count as none (jsonb_each_text refuses them). */
export const hasAbnormal = sql`exists (select 1 from jsonb_each_text(case when jsonb_typeof(${flagsCol}) = 'object' then ${flagsCol} else '{}'::jsonb end) f where f.value in ('high', 'low'))`;

export type LabListQuery = {
  orderedById?: string;
  /** Exact test name, any case. */
  testType?: string;
  urgency?: string;
  abnormal?: boolean;
  /** Ordered in this range and still open (a waiting bucket). */
  waiting?: { lte: Date; gt?: Date };
  /** Request or order code, test name, or the name / code / phone of a patient of this clinic. */
  search?: string;
  patientId?: string;
  visitId?: string;
  status?: string;
};

function listFilter(tenantId: string, q: LabListQuery): SQL {
  const where: (SQL | undefined)[] = [eq(labResults.tenantId, tenantId)];
  if (q.orderedById) where.push(eq(labResults.orderedById, lower(q.orderedById)));
  if (q.testType) where.push(sql`lower(${labResults.requestTestType}) = lower(${q.testType})`);
  if (q.urgency && ['routine', 'urgent', 'stat'].includes(q.urgency)) where.push(eq(labResults.requestUrgency, q.urgency as 'routine'));
  if (q.abnormal) where.push(hasAbnormal);
  if (q.waiting) {
    where.push(lte(labResults.orderDate, q.waiting.lte), q.waiting.gt ? gt(labResults.orderDate, q.waiting.gt) : undefined);
    where.push(inArray(labResults.status, OPEN_LAB_STATUSES));
  } else if (q.status && (['ordered', 'in-progress', 'completed', 'reviewed', 'cancelled'] as string[]).includes(q.status)) {
    where.push(eq(labResults.status, q.status as LabStatus));
  }
  if (q.patientId) where.push(eq(labResults.patientId, lower(q.patientId)));
  if (q.visitId) where.push(eq(labResults.visitId, lower(q.visitId)));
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
    where.push(
      or(ilike(labResults.requestCode, pattern), ilike(labResults.orderCode, pattern), ilike(labResults.requestTestType, pattern), inArray(labResults.patientId, matching))
    );
  }
  return and(...where)!;
}

const LIST_POPULATE: LabPopulateOptions = { users: ['orderedBy', 'reviewedBy'] };

/** This clinic's lab results, newest first, populated; with `offset`, also the total. */
export async function listLabs(
  tenantId: string,
  q: LabListQuery,
  page: { limit: number; offset?: number },
  db: DbOrTx = getDb()
): Promise<{ rows: LabDoc[]; total?: number }> {
  const where = listFilter(tenantId, q);
  const paged = page.offset !== undefined;
  const [rows, total] = await Promise.all([
    db.select().from(labResults).where(where).orderBy(desc(labResults.orderDate), desc(labResults.id)).limit(page.limit).offset(page.offset ?? 0),
    paged ? db.select({ n: count() }).from(labResults).where(where).then(([r]) => r?.n ?? 0) : Promise.resolve(undefined),
  ]);
  const docs = rows.map((r) => labDoc(r));
  await populateLabs(tenantId, docs, LIST_POPULATE, db);
  return { rows: docs, total };
}

/** Request codes in the order the tests were placed (LAB-000123-1, -2… numerically). */
export const byRequestCode = (a: Record<string, any>, b: Record<string, any>) =>
  String(a.requestCode ?? '').localeCompare(String(b.requestCode ?? ''), undefined, { numeric: true });

/**
 * The lab results list, one row per order (tests placed together share `orderCode`; a test
 * without one is its own row), newest first, with the filters matched test by test. Each row
 * carries what the list shows of its tests.
 */
export async function listLabOrders(
  tenantId: string,
  q: LabListQuery,
  page: { limit: number; offset: number },
  db: DbOrTx = getDb()
): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const where = listFilter(tenantId, q);
  const key = sql<string>`coalesce(${labResults.orderCode}, ${labResults.id})`;
  const [groups, [{ n: total }]] = await Promise.all([
    db
      .select({ key, orderDate: sql<Date>`max(${labResults.orderDate})`.mapWith((v) => new Date(v)), lastId: sql<string>`max(${labResults.id})` })
      .from(labResults)
      .where(where)
      .groupBy(sql`1`)
      .orderBy(desc(sql`2`), desc(sql`3`))
      .limit(page.limit)
      .offset(page.offset),
    db.select({ n: sql<number>`count(distinct coalesce(${labResults.orderCode}, ${labResults.id}))::int` }).from(labResults).where(where),
  ]);
  if (!groups.length) return { rows: [], total };
  const tests = await db
    .select()
    .from(labResults)
    .where(and(where, inArray(key, groups.map((g) => g.key))))
    .orderBy(asc(labResults.id));
  const byKey = new Map<string, LabRow[]>();
  for (const t of tests) {
    const k = t.orderCode ?? t.id;
    byKey.set(k, [...(byKey.get(k) ?? []), t]);
  }
  const rows = groups.map((g) => {
    const list = byKey.get(g.key) ?? [];
    const first = list[0];
    return compact({
      _id: g.key,
      orderCode: first?.orderCode,
      patient: first?.patientId,
      visit: first?.visitId,
      orderedBy: first?.orderedById,
      orderDate: g.orderDate,
      urgency: first?.requestUrgency,
      lastId: g.lastId,
      tests: list
        .map((t) =>
          compact({
            _id: t.id,
            requestCode: t.requestCode,
            testType: t.requestTestType,
            urgency: t.requestUrgency,
            status: t.status,
            abnormalFlags: t.abnormalFlags,
            resultDate: t.resultDate,
            reviewedAt: t.reviewedAt,
            notificationSent: t.notificationSent,
          })
        )
        .sort(byRequestCode),
    }) as LabDoc;
  });
  await populateLabs(tenantId, rows, {}, db);
  return { rows, total };
}

/** The patient's earlier results for the same test (any case), newest result first, up to 6. */
export async function labHistory(tenantId: string, lab: { _id: string; patient: string; testType: string; orderDate?: Date }, db: DbOrTx = getDb()) {
  const rows = await db
    .select()
    .from(labResults)
    .where(
      and(
        eq(labResults.tenantId, tenantId),
        ne(labResults.id, lab._id),
        eq(labResults.patientId, lab.patient),
        sql`lower(${labResults.requestTestType}) = lower(${lab.testType})`,
        inArray(labResults.status, ['completed', 'reviewed']),
        isNotNull(labResults.results),
        lte(labResults.orderDate, lab.orderDate ?? new Date())
      )
    )
    .orderBy(sql`${labResults.resultDate} desc nulls last`, desc(labResults.orderDate))
    .limit(6);
  return rows.map((r) =>
    compact({ _id: r.id, requestCode: r.requestCode, orderDate: r.orderDate, resultDate: r.resultDate, results: r.results, abnormalFlags: r.abnormalFlags })
  );
}

/** Every test of an order (up to 50), by request code: the result-entry screen works the whole order. */
export async function orderTests(tenantId: string | null, orderCode: string, db: DbOrTx = getDb()): Promise<LabDoc[]> {
  const rows = await db
    .select()
    .from(labResults)
    .where(and(tenantId ? eq(labResults.tenantId, tenantId) : undefined, eq(labResults.orderCode, orderCode)))
    .orderBy(asc(labResults.id))
    .limit(50);
  return rows.map((r) => labDoc(r)).sort(byRequestCode);
}

/** The open tests of these patients (the "At lab" list), oldest order first. */
export async function openLabsOfPatients(tenantId: string, patientIds: string[], db: DbOrTx = getDb()): Promise<LabDoc[]> {
  const ids = hexIds(patientIds);
  if (!ids.length) return [];
  const rows = await db
    .select()
    .from(labResults)
    .where(and(eq(labResults.tenantId, tenantId), inArray(labResults.patientId, ids), inArray(labResults.status, OPEN_LAB_STATUSES)))
    .orderBy(asc(labResults.orderDate), asc(labResults.id));
  return rows.map((r) => labDoc(r));
}

/** Ids and statuses of the clinic's open requests (up to 2000), for a cheap change check. */
export async function openLabStatuses(tenantId: string, db: DbOrTx = getDb()): Promise<{ id: string; status: string }[]> {
  return db
    .select({ id: labResults.id, status: labResults.status })
    .from(labResults)
    .where(and(eq(labResults.tenantId, tenantId), inArray(labResults.status, OPEN_LAB_STATUSES)))
    .orderBy(asc(labResults.id))
    .limit(2000);
}

/** The lab insights: status counts, abnormal results to review, open orders by age, top tests, turnaround hours. */
export async function labInsights(
  tenantId: string,
  opts: { orderedById?: string; now: Date; buckets: { key: string; max: number | null }[] },
  db: DbOrTx = getDb()
): Promise<{ status: Record<string, number>; abnormalToReview: number; waiting: Map<string, number>; tests: { name: string; count: number }[]; hours: number[] }> {
  const scope = and(eq(labResults.tenantId, tenantId), opts.orderedById ? eq(labResults.orderedById, lower(opts.orderedById)) : undefined);
  const from90 = new Date(opts.now.getTime() - 90 * 86_400_000);
  const days = sql`floor(extract(epoch from (${opts.now.toISOString()}::timestamptz - ${labResults.orderDate})) / 86400)`;
  const bucketCase = sql.join(
    [
      sql`case`,
      ...opts.buckets.filter((b) => b.max !== null).map((b) => sql`when ${days} <= ${b.max}::int then ${b.key}::text`),
      sql`else ${opts.buckets[opts.buckets.length - 1].key}::text end`,
    ],
    sql` `
  );
  const name = sql<string>`trim(${labResults.requestTestType})`;
  const [statusRows, [abnormal], waitRows, testRows, turnaround] = await Promise.all([
    db.select({ status: labResults.status, n: count() }).from(labResults).where(scope).groupBy(labResults.status),
    db.select({ n: count() }).from(labResults).where(and(scope, eq(labResults.status, 'completed'), hasAbnormal)),
    db
      .select({ key: sql<string>`${bucketCase}`, n: count() })
      .from(labResults)
      .where(and(scope, inArray(labResults.status, OPEN_LAB_STATUSES)))
      .groupBy(sql`1`),
    db
      .select({ name: sql<string>`(array_agg(${name} order by ${labResults.createdAt}, ${labResults.id}))[1]`, n: count() })
      .from(labResults)
      .where(and(scope, gte(labResults.orderDate, from90), ne(labResults.status, 'cancelled'), sql`coalesce(${name}, '') <> ''`))
      .groupBy(sql`lower(${name})`)
      .orderBy(desc(count()), asc(sql`lower(${name})`))
      .limit(6),
    db
      .select({ h: sql<number>`extract(epoch from (${labResults.resultDate} - ${labResults.orderDate})) / 3600`.mapWith(Number) })
      .from(labResults)
      .where(and(scope, gte(labResults.resultDate, from90), sql`${labResults.resultDate} >= ${labResults.orderDate}`))
      .orderBy(sql`1`)
      .limit(5000),
  ]);
  return {
    status: Object.fromEntries(statusRows.map((r) => [r.status || 'ordered', r.n])),
    abnormalToReview: abnormal?.n ?? 0,
    waiting: new Map(waitRows.map((r) => [r.key, r.n])),
    tests: testRows.map((r) => ({ name: r.name, count: r.n })),
    hours: turnaround.map((r) => r.h),
  };
}

/** A visit's tests: linked by `visit` or in the visit's own list (`alsoIds`), newest order first. */
export async function labsOfVisit(
  tenantId: string,
  visitId: string,
  opts: { alsoIds?: string[]; limit?: number } = {},
  db: DbOrTx = getDb()
): Promise<LabDoc[]> {
  if (!isHexId(lower(visitId))) return [];
  const also = hexIds(opts.alsoIds ?? []);
  const rows = await db
    .select()
    .from(labResults)
    .where(and(eq(labResults.tenantId, tenantId), also.length ? or(eq(labResults.visitId, lower(visitId)), inArray(labResults.id, also)) : eq(labResults.visitId, lower(visitId))))
    .orderBy(desc(labResults.orderDate), desc(labResults.id))
    .limit(opts.limit ?? 1000);
  return rows.map((r) => labDoc(r));
}

/**
 * These lab results of a clinic (`null`: with no clinic) in the order they were made: the tests a
 * visit's lab request lists (its links have no order of their own).
 */
export async function labsInOrderMade(tenantId: string | null, ids: string[], db: DbOrTx = getDb()): Promise<LabDoc[]> {
  const list = hexIds(ids);
  if (!list.length) return [];
  const rows = await db
    .select()
    .from(labResults)
    .where(and(tenantIs(tenantId), inArray(labResults.id, list)))
    .orderBy(asc(labResults.createdAt), asc(labResults.id));
  return rows.map((r) => labDoc(r));
}

/** A patient's tests at this clinic, newest order first unless `oldestFirst`. */
export async function patientLabs(
  tenantId: string,
  patientId: string,
  q: { statuses?: LabStatus[]; statusNot?: LabStatus; orderFrom?: Date; orderTo?: Date; oldestFirst?: boolean; limit?: number } = {},
  db: DbOrTx = getDb()
): Promise<LabDoc[]> {
  if (!isHexId(lower(patientId))) return [];
  const rows = await db
    .select()
    .from(labResults)
    .where(
      and(
        eq(labResults.tenantId, tenantId),
        eq(labResults.patientId, lower(patientId)),
        q.statuses ? inArray(labResults.status, q.statuses) : undefined,
        q.statusNot ? ne(labResults.status, q.statusNot) : undefined,
        q.orderFrom ? gte(labResults.orderDate, q.orderFrom) : undefined,
        q.orderTo ? lte(labResults.orderDate, q.orderTo) : undefined
      )
    )
    .orderBy(...(q.oldestFirst ? [asc(labResults.orderDate), asc(labResults.id)] : [desc(labResults.orderDate), desc(labResults.id)]))
    .limit(q.limit ?? 1000);
  return rows.map((r) => labDoc(r));
}

/** A patient's test counts at this clinic: all, at the lab (open) and completed awaiting review. */
export async function patientLabCounts(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<{ total: number; atLab: number; toReview: number }> {
  if (!isHexId(lower(patientId))) return { total: 0, atLab: 0, toReview: 0 };
  const [row] = await db
    .select({
      total: count(),
      atLab: sql<number>`count(*) filter (where ${labResults.status} in ('ordered', 'in-progress'))::int`,
      toReview: sql<number>`count(*) filter (where ${labResults.status} = 'completed')::int`,
    })
    .from(labResults)
    .where(and(eq(labResults.tenantId, tenantId), eq(labResults.patientId, lower(patientId))));
  return { total: row?.total ?? 0, atLab: row?.atLab ?? 0, toReview: row?.toReview ?? 0 };
}

// ── Codes ────────────────────────────────────────────────────────────────────────────────

/** LAB-000123 (counter key 'labRequest'). An order's code; its tests' codes derive from it. */
export async function nextLabRequestCode(tenantId: string, db: DbOrTx = getDb()): Promise<string> {
  const tid = lower(String(tenantId));
  const seq = await nextSequence(
    tid,
    'labRequest',
    async () => {
      // The LAB-<n> part only: a test code like LAB-000123-2 must not seed as 2.
      const [row] = await db
        .select({
          max: sql<number | null>`max(greatest(
            coalesce(substring(${labResults.requestCode} from '^[Ll][Aa][Bb]-([0-9]+)')::bigint, 0),
            coalesce(substring(${labResults.orderCode} from '^[Ll][Aa][Bb]-([0-9]+)')::bigint, 0)))`,
        })
        .from(labResults)
        .where(eq(labResults.tenantId, tid));
      return Number(row?.max ?? 0);
    },
    db
  );
  return formatCode('LAB', seq);
}

// ── Writing ──────────────────────────────────────────────────────────────────────────────

export type LabRequestInput = {
  testType: string;
  testCode?: string | null;
  description?: string | null;
  urgency?: 'routine' | 'urgent' | 'stat' | null;
  specialInstructions?: string | null;
  fastingRequired?: boolean | null;
  preparationNotes?: string | null;
};

export type ThirdPartyLabInput = {
  labName: string;
  labId?: string | null;
  labCode?: string | null;
  integrationType?: 'manual' | 'api' | 'hl7' | 'other' | null;
  externalRequestId?: string | null;
  externalResultId?: string | null;
  status?: 'pending' | 'sent' | 'received' | 'error' | null;
  sentAt?: Date | null;
  receivedAt?: Date | null;
  errorMessage?: string | null;
};

/** A request subdocument as columns: given whole, with Mongoose's defaults (routine, not fasting). */
function requestColumns(r: LabRequestInput) {
  return {
    requestTestType: r.testType,
    requestTestCode: r.testCode || null,
    requestDescription: r.description || null,
    requestUrgency: r.urgency || 'routine',
    requestSpecialInstructions: r.specialInstructions || null,
    requestFastingRequired: r.fastingRequired ?? false,
    requestPreparationNotes: r.preparationNotes || null,
  } as const;
}

/** A third-party lab subdocument as columns, replacing the old one (defaults: manual, pending). */
export function thirdPartyColumns(t: ThirdPartyLabInput | null) {
  return {
    thirdPartyLabName: t?.labName ?? null,
    thirdPartyLabId: t?.labId || null,
    thirdPartyLabCode: t?.labCode || null,
    thirdPartyIntegrationType: t ? t.integrationType || 'manual' : null,
    thirdPartyApiEndpoint: null,
    thirdPartyApiKey: null,
    thirdPartyExternalRequestId: t?.externalRequestId || null,
    thirdPartyExternalResultId: t?.externalResultId || null,
    thirdPartyStatus: t ? t.status || 'pending' : null,
    thirdPartySentAt: t?.sentAt ?? null,
    thirdPartyReceivedAt: t?.receivedAt ?? null,
    thirdPartyErrorMessage: t?.errorMessage || null,
  } as const;
}

const toDate = (v: unknown): Date | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = new Date(v as string);
  if (Number.isNaN(d.getTime())) throw new LabInputError();
  return d;
};

/** A value the database can't take (a date that doesn't parse). The route answers 400. */
export class LabInputError extends Error {
  constructor(message = 'Invalid lab result data') {
    super(message);
    this.name = 'LabInputError';
  }
}

export type NewLabTest = {
  patientId: string;
  visitId?: string | null;
  orderedById?: string | null;
  orderDate?: Date | string | null;
  requestCode: string;
  orderCode: string;
  request: LabRequestInput;
  thirdPartyLab?: ThirdPartyLabInput | null;
  results?: Record<string, unknown> | null;
  resultDate?: Date | string | null;
  interpretation?: string | null;
  referenceRanges?: Record<string, unknown> | null;
  abnormalFlags?: Record<string, 'high' | 'low' | 'normal'> | null;
  status?: LabStatus;
  reviewedById?: string | null;
  reviewedAt?: Date | string | null;
};

const optId = (id?: string | null) => (id && isHexId(lower(id)) ? lower(id) : null);

/**
 * The tests of one order, all saved or none, in the order given. When they name a visit, they
 * are added to its list of ordered tests too.
 */
export async function createLabTests(tenantId: string, tests: NewLabTest[], db: DbOrTx = getDb()): Promise<LabRow[]> {
  if (!tests.length) return [];
  return db.transaction(async (tx) => {
    const values = tests.map((t) => ({
      id: newId(),
      tenantId,
      patientId: lower(t.patientId),
      visitId: optId(t.visitId),
      orderedById: optId(t.orderedById),
      orderDate: toDate(t.orderDate) ?? new Date(),
      requestCode: t.requestCode,
      orderCode: t.orderCode,
      ...requestColumns(t.request),
      ...thirdPartyColumns(t.thirdPartyLab ?? null),
      results: t.results ?? null,
      resultDate: toDate(t.resultDate) ?? null,
      interpretation: t.interpretation || null,
      referenceRanges: t.referenceRanges ?? null,
      abnormalFlags: t.abnormalFlags ?? null,
      status: t.status ?? 'ordered',
      reviewedById: optId(t.reviewedById),
      reviewedAt: toDate(t.reviewedAt) ?? null,
    }));
    const rows = await tx.insert(labResults).values(values).returning();
    const visitIds = [...new Set(rows.map((r) => r.visitId).filter((v): v is string => !!v))];
    for (const visitId of visitIds) {
      await tx
        .insert(visitLabResults)
        .values(rows.filter((r) => r.visitId === visitId).map((r) => ({ visitId, labResultId: r.id })))
        .onConflictDoNothing();
    }
    const order = new Map(values.map((v, i) => [v.id, i]));
    return rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  });
}

/** What a lab result update may change, in the API's names; `unset` clears columns. */
export type LabChanges = {
  patient?: string;
  visit?: string;
  orderedBy?: string;
  orderDate?: Date | string | null;
  request?: LabRequestInput;
  /** Only the descriptive fields given are changed (Mongo's dotted `$set`); a lab is added when none is set. */
  thirdPartyLab?: Partial<ThirdPartyLabInput>;
  results?: Record<string, unknown>;
  resultDate?: Date | string | null;
  interpretation?: string;
  referenceRanges?: Record<string, unknown>;
  abnormalFlags?: Record<string, 'high' | 'low' | 'normal'>;
  status?: LabStatus;
  reviewedBy?: string;
  reviewedAt?: Date;
  receivedBy?: string;
  receivedAt?: Date;
  performedBy?: string;
  awaitingReview?: boolean;
  unset?: ('reviewedBy' | 'reviewedAt' | 'awaitingReview')[];
};

const THIRD_PARTY_KEYS: Record<string, keyof typeof labResults.$inferInsert> = {
  labName: 'thirdPartyLabName',
  labId: 'thirdPartyLabId',
  labCode: 'thirdPartyLabCode',
  integrationType: 'thirdPartyIntegrationType',
};

/** Applies the changes to one of this clinic's lab results; null when it isn't the clinic's. */
export async function updateLab(tenantId: string, id: string, changes: LabChanges, db: DbOrTx = getDb()): Promise<LabRow | null> {
  if (!isHexId(lower(id))) return null;
  const set: Partial<typeof labResults.$inferInsert> = { updatedAt: new Date() };
  if (changes.patient) set.patientId = lower(changes.patient);
  if (changes.visit) set.visitId = lower(changes.visit);
  if (changes.orderedBy) set.orderedById = lower(changes.orderedBy);
  if (changes.orderDate !== undefined) set.orderDate = toDate(changes.orderDate) ?? undefined;
  if (changes.request) Object.assign(set, requestColumns(changes.request));
  if (changes.results !== undefined) set.results = changes.results;
  if (changes.resultDate !== undefined) set.resultDate = toDate(changes.resultDate);
  if (changes.interpretation !== undefined) set.interpretation = changes.interpretation;
  if (changes.referenceRanges !== undefined) set.referenceRanges = changes.referenceRanges;
  if (changes.abnormalFlags !== undefined) set.abnormalFlags = changes.abnormalFlags;
  if (changes.status) set.status = changes.status;
  if (changes.reviewedBy) set.reviewedById = lower(changes.reviewedBy);
  if (changes.reviewedAt) set.reviewedAt = changes.reviewedAt;
  if (changes.receivedBy) set.receivedById = lower(changes.receivedBy);
  if (changes.receivedAt) set.receivedAt = changes.receivedAt;
  if (changes.performedBy) set.performedById = lower(changes.performedBy);
  if (changes.awaitingReview !== undefined) set.awaitingReview = changes.awaitingReview;
  for (const key of changes.unset ?? []) {
    if (key === 'reviewedBy') set.reviewedById = null;
    if (key === 'reviewedAt') set.reviewedAt = null;
    if (key === 'awaitingReview') set.awaitingReview = null;
  }
  const tp = changes.thirdPartyLab;
  if (tp) {
    for (const [k, v] of Object.entries(tp)) {
      const column = THIRD_PARTY_KEYS[k];
      if (column && v !== undefined) (set as Record<string, unknown>)[column] = v;
    }
    // A lab added here gets the subdocument's defaults.
    if (tp.labName) {
      set.thirdPartyIntegrationType = (set.thirdPartyIntegrationType ?? sql`coalesce(${labResults.thirdPartyIntegrationType}, 'manual')`) as never;
      set.thirdPartyStatus = sql`coalesce(${labResults.thirdPartyStatus}, 'pending')` as never;
    }
  }
  const [row] = await db
    .update(labResults)
    .set(set)
    .where(and(eq(labResults.tenantId, tenantId), eq(labResults.id, lower(id))))
    .returning();
  return row ?? null;
}

/** Replaces the third-party lab of a test (a send to a partner lab, or its error). */
export async function setThirdPartyLab(tenantId: string, id: string, lab: ThirdPartyLabInput, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(labResults)
    .set({ ...thirdPartyColumns(lab), updatedAt: new Date() })
    .where(and(eq(labResults.tenantId, tenantId), eq(labResults.id, lower(id))));
}

/** The tests a partner lab's result can be for (up to 2: more than one is ambiguous). Any clinic. */
export async function labsForWebhook(
  q: { externalRequestId: string; labCode?: string; notLabCodes?: string[]; requestCode?: string },
  db: DbOrTx = getDb()
): Promise<LabRow[]> {
  return db
    .select()
    .from(labResults)
    .where(
      and(
        eq(labResults.thirdPartyExternalRequestId, q.externalRequestId),
        inArray(labResults.thirdPartyStatus, ['sent', 'received']),
        q.labCode ? eq(labResults.thirdPartyLabCode, q.labCode) : undefined,
        !q.labCode && q.notLabCodes?.length
          ? or(isNull(labResults.thirdPartyLabCode), notInArray(labResults.thirdPartyLabCode, q.notLabCodes))
          : undefined,
        q.requestCode ? eq(labResults.requestCode, q.requestCode) : undefined
      )
    )
    .limit(2);
}

/** A partner lab's result applied to a test: completed, back to review, the lab's ids noted. */
export async function applyPartnerResult(
  id: string,
  r: { results: unknown; resultDate: Date; referenceRanges?: unknown; abnormalFlags?: unknown; interpretation?: string; externalResultId: string | null },
  db: DbOrTx = getDb()
): Promise<LabRow | null> {
  const [row] = await db
    .update(labResults)
    .set({
      results: (r.results ?? null) as Record<string, unknown> | null,
      resultDate: r.resultDate,
      referenceRanges: (r.referenceRanges ?? null) as Record<string, unknown> | null,
      abnormalFlags: (r.abnormalFlags ?? null) as Record<string, 'high'> | null,
      interpretation: r.interpretation ?? null,
      status: 'completed',
      awaitingReview: true,
      reviewedById: null,
      reviewedAt: null,
      thirdPartyExternalResultId: sql`case when ${labResults.thirdPartyLabName} is null then null else ${r.externalResultId}::text end`,
      thirdPartyStatus: sql`case when ${labResults.thirdPartyLabName} is null then null else 'received' end`,
      thirdPartyReceivedAt: sql`case when ${labResults.thirdPartyLabName} is null then null else now() end`,
      updatedAt: new Date(),
    })
    .where(eq(labResults.id, lower(id)))
    .returning();
  return row ?? null;
}

// ── Files ────────────────────────────────────────────────────────────────────────────────

/** Bytes of files on the lab result, for the inline-storage budget. */
export async function labAttachmentBytes(labId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`coalesce(sum(${labResultAttachments.size}), 0)`.mapWith(Number) })
    .from(labResultAttachments)
    .where(eq(labResultAttachments.labResultId, lower(labId)));
  return row?.n ?? 0;
}

/**
 * Attach a file to one of this clinic's lab results, after its files; with `complete`, a file
 * sent as the result also completes a test still open (result date and performer set if missing,
 * held for review when lab staff did it). The row is locked so parallel uploads get their own
 * positions. Null when the test isn't the clinic's.
 */
export async function addLabAttachment(
  tenantId: string,
  labId: string,
  file: { filename: string; contentType: string; size: number; url: string; notes?: string; uploadedById?: string | null },
  complete: { by: string; labStaff: boolean } | null,
  db: DbOrTx = getDb()
): Promise<{ row: LabRow; completedNow: boolean } | null> {
  if (!isHexId(lower(labId))) return null;
  return db.transaction(async (tx) => {
    const [lab] = await tx
      .select()
      .from(labResults)
      .where(and(eq(labResults.tenantId, tenantId), eq(labResults.id, lower(labId))))
      .for('update');
    if (!lab) return null;
    const [{ next }] = await tx
      .select({ next: sql<number>`coalesce(max(${labResultAttachments.position}) + 1, 0)`.mapWith(Number) })
      .from(labResultAttachments)
      .where(eq(labResultAttachments.labResultId, lab.id));
    await tx.insert(labResultAttachments).values({
      id: newId(),
      labResultId: lab.id,
      position: next,
      filename: file.filename,
      contentType: file.contentType,
      size: file.size,
      url: file.url,
      notes: file.notes ?? null,
      uploadedById: optId(file.uploadedById),
      uploadDate: new Date(),
    });
    const completedNow = !!complete && (lab.status === 'ordered' || lab.status === 'in-progress');
    const set: Partial<typeof labResults.$inferInsert> = { updatedAt: new Date() };
    if (completedNow) {
      set.status = 'completed';
      if (!lab.resultDate) set.resultDate = new Date();
      if (!lab.performedById) set.performedById = optId(complete!.by);
      if (complete!.labStaff) set.awaitingReview = true;
    }
    const [row] = await tx.update(labResults).set(set).where(eq(labResults.id, lab.id)).returning();
    return { row, completedNow };
  });
}

/** One file of one of this clinic's lab results, with its contents, and the test's patient. */
export async function getLabAttachment(
  tenantId: string,
  labId: string,
  fileId: string,
  db: DbOrTx = getDb()
): Promise<{ patientId: string; file: { filename: string; contentType: string | null; url: string | null } } | null> {
  if (!isHexId(lower(labId)) || !isHexId(lower(fileId))) return null;
  const [row] = await db
    .select({ patientId: labResults.patientId, filename: labResultAttachments.filename, contentType: labResultAttachments.contentType, url: labResultAttachments.url })
    .from(labResultAttachments)
    .innerJoin(labResults, eq(labResults.id, labResultAttachments.labResultId))
    .where(and(eq(labResults.tenantId, tenantId), eq(labResults.id, lower(labId)), eq(labResultAttachments.id, lower(fileId))));
  if (!row) return null;
  return { patientId: row.patientId, file: { filename: row.filename, contentType: row.contentType, url: row.url } };
}

// ── Telling the patient ──────────────────────────────────────────────────────────────────

/** Notes that the patient was told (the staff "tell the patient" button). */
export async function markLabNotified(tenantId: string, id: string, method: 'email' | 'sms' | 'both', db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(labResults)
    .set({ notificationSent: true, notificationSentAt: new Date(), notificationMethod: method, updatedAt: new Date() })
    .where(and(eq(labResults.tenantId, tenantId), eq(labResults.id, lower(id))));
}

/** Claims the result's notification before sending; false when it was sent or another run holds it. */
export async function claimLabNotification(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(labResults)
    .set({ notificationClaimedAt: new Date() })
    .where(
      and(eq(labResults.tenantId, tenantId), eq(labResults.id, lower(id)), eq(labResults.notificationSent, false), claimFree(labResults.notificationClaimedAt))
    )
    .returning({ id: labResults.id });
  return rows.length === 1;
}

/**
 * Settles a claim: `sent` records the delivery (and how), `final` marks a send that can never
 * go through as done, otherwise the claim is given back for the next run.
 */
export async function settleLabNotification(
  tenantId: string,
  id: string,
  outcome: { sent: true; method: 'email' | 'sms' | 'both' } | { sent: false; final: boolean },
  db: DbOrTx = getDb()
): Promise<void> {
  const set: Partial<typeof labResults.$inferInsert> = { notificationClaimedAt: null };
  if (outcome.sent) Object.assign(set, { notificationSent: true, notificationSentAt: new Date(), notificationMethod: outcome.method });
  else if (outcome.final) set.notificationSent = true;
  await db
    .update(labResults)
    .set(set)
    .where(and(eq(labResults.tenantId, tenantId), eq(labResults.id, lower(id))));
}

/** Results to tell patients about: reviewed, or completed and not held for review; oldest change first. */
export async function labsToNotify(tenantId: string, limit: number, db: DbOrTx = getDb()): Promise<{ id: string; notificationAttempts: number | null }[]> {
  return db
    .select({ id: labResults.id, notificationAttempts: labResults.notificationAttempts })
    .from(labResults)
    .where(
      and(
        eq(labResults.tenantId, tenantId),
        or(eq(labResults.status, 'reviewed'), and(eq(labResults.status, 'completed'), sql`${labResults.awaitingReview} is not true`)),
        eq(labResults.notificationSent, false),
        isNull(labResults.notificationFailedAt)
      )
    )
    .orderBy(asc(labResults.updatedAt), asc(labResults.id))
    .limit(limit);
}

/** Counts a run that didn't reach the patient; `gaveUp` retires the result. */
export async function noteLabNotificationAttempt(tenantId: string, id: string, attempts: number, gaveUp: boolean, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(labResults)
    .set({ notificationAttempts: attempts, ...(gaveUp ? { notificationFailedAt: new Date() } : {}) })
    .where(and(eq(labResults.tenantId, tenantId), eq(labResults.id, lower(id))));
}

/**
 * Claims, one by one, the tests of this test's order (or just this test) that the lab completed
 * and that await review, not yet announced: each is announced once. The claimed tests, by request code.
 */
export async function claimResultsInNotice(tenantId: string, labId: string, db: DbOrTx = getDb()): Promise<{ patientId: string | null; tests: LabDoc[] }> {
  const saved = await getLabRow(tenantId, labId, db);
  if (!saved) return { patientId: null, tests: [] };
  const qualifies = and(
    eq(labResults.tenantId, tenantId),
    eq(labResults.patientId, saved.patientId),
    eq(labResults.status, 'completed'),
    eq(labResults.awaitingReview, true),
    eq(labResults.notificationSent, false),
    isNull(labResults.resultsInNoticeAt)
  );
  const candidates = await db
    .select({ id: labResults.id })
    .from(labResults)
    .where(and(qualifies, saved.orderCode ? eq(labResults.orderCode, saved.orderCode) : eq(labResults.id, saved.id)))
    .limit(50);
  const tests: LabDoc[] = [];
  for (const c of candidates) {
    const [row] = await db
      .update(labResults)
      .set({ resultsInNoticeAt: new Date() })
      .where(and(qualifies, eq(labResults.id, c.id)))
      .returning();
    if (row) tests.push(labDoc(row));
  }
  return { patientId: saved.patientId, tests: tests.sort(byRequestCode) };
}
