import 'server-only';

import { and, count, desc, eq, getTableColumns, ilike, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { formatCode, nextSequence } from '@/lib/db/counters';
import { isHexId, newId } from '@/lib/db/ids';
import { likeText } from '@/lib/db/search';
import {
  appointments,
  documents,
  invoices,
  labResultAttachments,
  labResults,
  patientAttachments,
  patients,
  patientTenants,
  users,
  visitAttachments,
  visits,
} from '@/lib/db/schema';

/**
 * Clinic documents (`documents`). Replaces models/Document. Reads come back in the Mongo lean
 * shape the screens use: `_id`, `patient`, `visit`, `appointment`, `labResult`, `invoice`,
 * `uploadedBy`, `lastModifiedBy` and `medicalCertificate`, with linked records filled in when
 * they belong to the clinic.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);
const uniq = (ids: (string | null)[]) => [...new Set(ids.filter((id): id is string => !!id))];

export type DocumentRow = typeof documents.$inferSelect;
type DocumentInsert = typeof documents.$inferInsert;
export type DocumentStatus = DocumentRow['status'];
type Doc = Record<string, any>;

/** The stored fields under their Mongo names, links as id strings, empty fields left out. */
export function documentFields(r: DocumentRow): Doc {
  const cert =
    r.medicalCertificateIssueDate || r.medicalCertificateValidUntil || r.medicalCertificatePurpose || r.medicalCertificateRestrictions
      ? {
          issueDate: r.medicalCertificateIssueDate ?? undefined,
          validUntil: r.medicalCertificateValidUntil ?? undefined,
          purpose: r.medicalCertificatePurpose ?? undefined,
          restrictions: r.medicalCertificateRestrictions ?? undefined,
        }
      : null;
  const doc: Doc = {
    _id: r.id,
    tenantId: r.tenantId,
    documentCode: r.documentCode,
    title: r.title,
    description: r.description,
    category: r.category,
    documentType: r.documentType,
    filename: r.filename,
    originalFilename: r.originalFilename,
    contentType: r.contentType,
    size: r.size,
    url: r.url,
    thumbnailUrl: r.thumbnailUrl,
    patient: r.patientId,
    visit: r.visitId,
    appointment: r.appointmentId,
    labResult: r.labResultId,
    invoice: r.invoiceId,
    tags: r.tags ?? [],
    scanned: r.scanned,
    ocrText: r.ocrText,
    expiryDate: r.expiryDate,
    expiryAlertsSent: r.expiryAlertsSent ?? [],
    metadata: r.metadata,
    referral: r.referral,
    imaging: r.imaging,
    medicalCertificate: cert,
    labResultMetadata: r.labResultMetadata,
    uploadedBy: r.uploadedById,
    uploadDate: r.uploadDate,
    lastModifiedBy: r.lastModifiedById,
    lastModifiedDate: r.lastModifiedDate,
    status: r.status,
    isConfidential: r.isConfidential,
    notes: r.notes,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
  for (const k of Object.keys(doc)) if (doc[k] === null || doc[k] === undefined) delete doc[k];
  return doc;
}

/** What the list, detail and edit answers carry: never the file, its storage details or OCR text. */
function publicFields(r: DocumentRow): Doc {
  const { ocrText: _o, url: _u, metadata: _m, ...rest } = documentFields(r);
  return rest;
}

/**
 * Every column except the file body (`url` may be a whole base64 file), the OCR text and the
 * storage metadata, which publicFields drops anyway; they read as empty. For list and detail
 * answers (Mongo's list did `.select('-ocrText -url -metadata')`).
 */
const { url: _url, ocrText: _ocrText, metadata: _metadata, ...withoutFile } = getTableColumns(documents);
export const documentColumnsWithoutFile = {
  ...withoutFile,
  url: sql<string>`''`,
  ocrText: sql<string | null>`null`,
  metadata: sql<Record<string, unknown> | null>`null`,
};

type Links = 'patient' | 'uploadedBy' | 'visit' | 'appointment' | 'labResult' | 'invoice';
const LIST_LINKS: Links[] = ['patient', 'uploadedBy', 'visit'];
const ALL_LINKS: Links[] = ['patient', 'uploadedBy', 'visit', 'appointment', 'labResult', 'invoice'];

/** Fill in linked records: the clinic's own, and the uploader by name. Others read null. */
async function populate(tenantId: string, rows: DocumentRow[], links: Links[], db: DbOrTx): Promise<Doc[]> {
  const tid = hex(tenantId)!;
  const want = new Set(links);
  const ids = (pick: (r: DocumentRow) => string | null, link: Links) => (want.has(link) ? uniq(rows.map(pick)) : []);
  const [pIds, uIds, vIds, aIds, lIds, iIds] = [
    ids((r) => r.patientId, 'patient'),
    ids((r) => r.uploadedById, 'uploadedBy'),
    ids((r) => r.visitId, 'visit'),
    ids((r) => r.appointmentId, 'appointment'),
    ids((r) => r.labResultId, 'labResult'),
    ids((r) => r.invoiceId, 'invoice'),
  ];
  const [ps, us, vs, as, ls, is] = await Promise.all([
    pIds.length
      ? db
          .select({ _id: patients.id, firstName: patients.firstName, lastName: patients.lastName, patientCode: patients.patientCode })
          .from(patients)
          .innerJoin(patientTenants, and(eq(patientTenants.patientId, patients.id), eq(patientTenants.tenantId, tid)))
          .where(inArray(patients.id, pIds))
      : [],
    uIds.length ? db.select({ _id: users.id, name: users.name }).from(users).where(inArray(users.id, uIds)) : [],
    vIds.length ? db.select({ _id: visits.id, visitCode: visits.visitCode, date: visits.date }).from(visits).where(and(eq(visits.tenantId, tid), inArray(visits.id, vIds))) : [],
    aIds.length
      ? db.select({ _id: appointments.id, appointmentCode: appointments.appointmentCode }).from(appointments).where(and(eq(appointments.tenantId, tid), inArray(appointments.id, aIds)))
      : [],
    lIds.length ? db.select({ _id: labResults.id, requestCode: labResults.requestCode }).from(labResults).where(and(eq(labResults.tenantId, tid), inArray(labResults.id, lIds))) : [],
    iIds.length ? db.select({ _id: invoices.id, invoiceNumber: invoices.invoiceNumber }).from(invoices).where(and(eq(invoices.tenantId, tid), inArray(invoices.id, iIds))) : [],
  ]);
  const maps: Record<Links, Map<string, unknown>> = {
    patient: new Map(ps.map((x) => [x._id, x])),
    uploadedBy: new Map(us.map((x) => [x._id, x])),
    visit: new Map(vs.map((x) => [x._id, x])),
    appointment: new Map(as.map((x) => [x._id, x])),
    labResult: new Map(ls.map((x) => [x._id, x])),
    invoice: new Map(is.map((x) => [x._id, x])),
  };
  return rows.map((r) => {
    const doc = publicFields(r);
    for (const link of links) if (doc[link]) doc[link] = maps[link].get(doc[link]) ?? null;
    return doc;
  });
}

// ---------------------------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------------------------

export interface DocumentFilters {
  /** "all" = active and archived. Deleted documents are never listed. */
  status?: 'active' | 'archived' | 'all';
  patientId?: string;
  visitId?: string;
  category?: string;
  documentType?: string;
  /** Not filed to any patient. */
  unfiled?: boolean;
  confidential?: boolean;
  /** Expired, or expiring by this time (a certificate counts by its "valid until"). */
  expiringBy?: Date;
  search?: string;
}

function filterWhere(tenantId: string, f: DocumentFilters): SQL | null {
  const tid = hex(tenantId);
  if (!tid) return null;
  const conds: (SQL | undefined)[] = [
    eq(documents.tenantId, tid),
    f.status === 'all' ? inArray(documents.status, ['active', 'archived']) : eq(documents.status, f.status === 'archived' ? 'archived' : 'active'),
  ];
  if (f.patientId !== undefined) {
    const id = hex(f.patientId);
    if (!id) return null;
    conds.push(eq(documents.patientId, id));
  }
  if (f.visitId !== undefined) {
    const id = hex(f.visitId);
    if (!id) return null;
    conds.push(eq(documents.visitId, id));
  }
  if (f.category) conds.push(eq(documents.category, f.category as DocumentRow['category']));
  if (f.documentType) conds.push(eq(documents.documentType, f.documentType as DocumentRow['documentType']));
  if (f.unfiled) conds.push(isNull(documents.patientId));
  if (f.confidential) conds.push(eq(documents.isConfidential, true));
  if (f.expiringBy) conds.push(sql`coalesce(${documents.expiryDate}, ${documents.medicalCertificateValidUntil}) <= ${f.expiringBy.toISOString()}::timestamptz`);
  const search = (f.search ?? '').trim().slice(0, 100);
  if (search) {
    const p = likeText(search);
    const words = search.split(/\s+/).filter(Boolean).map(likeText);
    // Partial words, and patients of the clinic by name or code (every word must match).
    const patientMatch = sql`exists (select 1 from patients p join patient_tenants pt on pt.patient_id = p.id and pt.tenant_id = ${tid}
      where p.id = "documents"."patient_id" and ${and(...words.map((w) => sql`(p.first_name ilike ${w} or p.last_name ilike ${w} or p.patient_code ilike ${w})`))})`;
    conds.push(
      or(
        ilike(documents.title, p),
        ilike(documents.documentCode, p),
        ilike(documents.originalFilename, p),
        sql`exists (select 1 from unnest(${documents.tags}) t where t ilike ${p})`,
        patientMatch
      )
    );
  }
  return and(...conds)!;
}

/** Documents matching the filters, newest upload first, with patient, uploader and visit. */
export async function listDocuments(
  tenantId: string,
  filters: DocumentFilters,
  opts: { offset: number; limit: number },
  db: DbOrTx = getDb()
): Promise<{ rows: Doc[]; total: number }> {
  const where = filterWhere(tenantId, filters);
  if (!where) return { rows: [], total: 0 };
  const [rows, [{ n }]] = await Promise.all([
    db.select(documentColumnsWithoutFile).from(documents).where(where).orderBy(desc(documents.uploadDate), desc(documents.id)).offset(opts.offset).limit(opts.limit),
    db.select({ n: count() }).from(documents).where(where),
  ]);
  return { rows: await populate(tenantId, rows, LIST_LINKS, db), total: n };
}

// ---------------------------------------------------------------------------------------------
// One document
// ---------------------------------------------------------------------------------------------

/** The stored row (file included), any status. */
export async function getDocumentRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<DocumentRow | null> {
  const tid = hex(tenantId);
  const did = hex(id);
  if (!tid || !did) return null;
  const [row] = await db.select().from(documents).where(and(eq(documents.tenantId, tid), eq(documents.id, did))).limit(1);
  return row ?? null;
}

/** A document that isn't deleted, with every link filled in, without its file. */
export async function getDocumentDetail(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  const tid = hex(tenantId);
  const did = hex(id);
  if (!tid || !did) return null;
  const [row] = await db
    .select(documentColumnsWithoutFile)
    .from(documents)
    .where(and(eq(documents.tenantId, tid), eq(documents.id, did)))
    .limit(1);
  if (!row || row.status === 'deleted') return null;
  const [doc] = await populate(tenantId, [row], ALL_LINKS, db);
  return doc;
}

/** Shape a row for an answer (patient and uploader filled in), as after an upload. */
export async function documentAnswer(tenantId: string, row: DocumentRow, db: DbOrTx = getDb()): Promise<Doc> {
  const [doc] = await populate(tenantId, [row], ['patient', 'uploadedBy'], db);
  return doc;
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

/** Next DOC-xxxxxx code of a clinic, seeded from the highest code on file. */
async function nextDocumentCode(tenantId: string, db: DbOrTx): Promise<string> {
  const seq = await nextSequence(
    tenantId,
    'document',
    async () => {
      const [row] = await db
        .select({ max: sql<number | null>`max(substring(${documents.documentCode} from 5)::int)` })
        .from(documents)
        .where(and(eq(documents.tenantId, tenantId), sql`${documents.documentCode} ~ '^DOC-[0-9]{1,9}$'`));
      return Number(row?.max ?? 0);
    },
    db
  );
  return formatCode('DOC', seq);
}

export type NewDocument = Omit<DocumentInsert, 'id' | 'tenantId' | 'documentCode' | 'createdAt' | 'updatedAt'>;

/** A new document with the clinic's next code. */
export async function createDocument(tenantId: string, values: NewDocument, db: DbOrTx = getDb()): Promise<DocumentRow> {
  const tid = hex(tenantId)!;
  const [row] = await db
    .insert(documents)
    .values({ ...values, id: newId(), tenantId: tid, documentCode: await nextDocumentCode(tid, db) })
    .returning();
  return row;
}

/** Editable fields (lib/document-schema `updateDocumentSchema`) under their Mongo names. */
export interface DocumentEdit {
  title?: string;
  description?: string;
  category?: DocumentRow['category'];
  patient?: string | null;
  visit?: string | null;
  appointment?: string | null;
  labResult?: string | null;
  invoice?: string | null;
  tags?: string[];
  expiryDate?: Date | string | null;
  referral?: Record<string, unknown>;
  imaging?: Record<string, unknown>;
  medicalCertificate?: { issueDate?: Date | string | null; validUntil?: Date | string | null; purpose?: string; restrictions?: string };
  labResultMetadata?: Record<string, unknown>;
  status?: 'active' | 'archived';
  isConfidential?: boolean;
  notes?: string;
}

const asDate = (v: Date | string | null | undefined) => (v === undefined ? undefined : v === null || v === '' ? null : new Date(v));

/** Column values for an edit: `undefined` leaves a field, `null` clears it. */
export function documentEditColumns(e: DocumentEdit): Partial<DocumentInsert> {
  const out: Partial<DocumentInsert> = {};
  const put = <K extends keyof DocumentInsert>(k: K, v: DocumentInsert[K] | undefined) => {
    if (v !== undefined) out[k] = v;
  };
  put('title', e.title);
  put('description', e.description === undefined ? undefined : e.description || null);
  put('category', e.category);
  put('patientId', e.patient === undefined ? undefined : hex(e.patient));
  put('visitId', e.visit === undefined ? undefined : hex(e.visit));
  put('appointmentId', e.appointment === undefined ? undefined : hex(e.appointment));
  put('labResultId', e.labResult === undefined ? undefined : hex(e.labResult));
  put('invoiceId', e.invoice === undefined ? undefined : hex(e.invoice));
  put('tags', e.tags);
  put('expiryDate', asDate(e.expiryDate));
  put('referral', e.referral as DocumentInsert['referral']);
  put('imaging', e.imaging as DocumentInsert['imaging']);
  put('labResultMetadata', e.labResultMetadata as DocumentInsert['labResultMetadata']);
  if (e.medicalCertificate) {
    // Mongo replaced the whole sub-document.
    out.medicalCertificateIssueDate = asDate(e.medicalCertificate.issueDate) ?? null;
    out.medicalCertificateValidUntil = asDate(e.medicalCertificate.validUntil) ?? null;
    out.medicalCertificatePurpose = e.medicalCertificate.purpose ?? null;
    out.medicalCertificateRestrictions = e.medicalCertificate.restrictions ?? null;
  }
  put('status', e.status);
  put('isConfidential', e.isConfidential);
  put('notes', e.notes);
  return out;
}

/** Edit a document that isn't deleted; null when there is none. */
export async function updateDocument(
  tenantId: string,
  id: string,
  values: Partial<DocumentInsert>,
  userId: string,
  db: DbOrTx = getDb()
): Promise<Doc | null> {
  const tid = hex(tenantId);
  const did = hex(id);
  if (!tid || !did) return null;
  const [row] = await db
    .update(documents)
    .set({ ...values, lastModifiedById: hex(userId), lastModifiedDate: new Date(), updatedAt: new Date() })
    .where(and(eq(documents.tenantId, tid), eq(documents.id, did), ne(documents.status, 'deleted')))
    .returning();
  if (!row) return null;
  const [doc] = await populate(tenantId, [row], ALL_LINKS, db);
  return doc;
}

/** Fields named Mongo-style (`metadata.x`, as lib/document-file reports them) as a metadata patch. */
const metadataPatch = (fields: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k.replace(/^metadata\./, ''), v instanceof Date ? v.toISOString() : v]));

/**
 * Mark a document deleted: the record stays for the audit trail, the file reference is wiped
 * (with any OCR text and thumbnail), and `fields` record where a Cloudinary file was.
 */
export async function markDocumentDeleted(
  tenantId: string,
  id: string,
  userId: string,
  fields: Record<string, unknown>,
  db: DbOrTx = getDb()
): Promise<{ _id: string; documentCode?: string; status: string } | null> {
  const tid = hex(tenantId);
  const did = hex(id);
  if (!tid || !did) return null;
  const now = new Date();
  const [row] = await db
    .update(documents)
    .set({
      status: 'deleted',
      url: 'removed:',
      ocrText: null,
      thumbnailUrl: null,
      lastModifiedById: hex(userId),
      lastModifiedDate: now,
      updatedAt: now,
      metadata: sql`coalesce(${documents.metadata}, '{}'::jsonb) || ${JSON.stringify(metadataPatch(fields))}::jsonb`,
    })
    .where(and(eq(documents.tenantId, tid), eq(documents.id, did)))
    .returning({ _id: documents.id, documentCode: documents.documentCode, status: documents.status });
  return row ? { _id: row._id, status: row.status, ...(row.documentCode ? { documentCode: row.documentCode } : {}) } : null;
}

/** Record file-removal fields (`metadata.x`) on a document. */
export async function setDocumentFileFields(id: string, fields: Record<string, unknown>, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(documents)
    .set({ metadata: sql`coalesce(${documents.metadata}, '{}'::jsonb) || ${JSON.stringify(metadataPatch(fields))}::jsonb` })
    .where(eq(documents.id, id));
}

/** Deleted documents whose Cloudinary file may still exist. */
export async function pendingFileRemovals(tenantId: string, limit: number, db: DbOrTx = getDb()) {
  return db
    .select({ _id: documents.id, url: documents.url, metadata: documents.metadata })
    .from(documents)
    .where(
      and(
        eq(documents.tenantId, hex(tenantId)!),
        eq(documents.status, 'deleted'),
        sql`${documents.metadata} ? 'cloudinaryPublicId'`,
        sql`not (${documents.metadata} ? 'fileRemovedAt')`
      )
    )
    .limit(limit);
}

/** The clinic's documents among `ids` that aren't deleted, for bulk delete. */
export async function documentsToDelete(tenantId: string, ids: string[], db: DbOrTx = getDb()) {
  const valid = uniq(ids.map(hex));
  if (!valid.length) return [];
  return db
    .select({ _id: documents.id, url: documents.url, metadata: documents.metadata, size: documents.size, documentCode: documents.documentCode, patient: documents.patientId })
    .from(documents)
    .where(and(eq(documents.tenantId, hex(tenantId)!), inArray(documents.id, valid), ne(documents.status, 'deleted')));
}

/** Mark a document scanned with its OCR text; null when there is no such document. */
export async function markDocumentScanned(tenantId: string, id: string, ocrText: string | null, userId: string, db: DbOrTx = getDb()) {
  const tid = hex(tenantId);
  const did = hex(id);
  if (!tid || !did) return null;
  const now = new Date();
  const [row] = await db
    .update(documents)
    .set({ scanned: true, ocrText: ocrText || null, lastModifiedById: hex(userId), lastModifiedDate: now, updatedAt: now })
    .where(and(eq(documents.tenantId, tid), eq(documents.id, did), ne(documents.status, 'deleted')))
    .returning({ _id: documents.id, documentCode: documents.documentCode, title: documents.title, scanned: documents.scanned });
  return row ?? null;
}

// ---------------------------------------------------------------------------------------------
// Figures
// ---------------------------------------------------------------------------------------------

/** The documents page's opening figures (see `app/api/documents/insights`). */
export async function documentInsights(tenantId: string, now: Date, horizon: Date, db: DbOrTx = getDb()) {
  const tid = hex(tenantId)!;
  const live = and(eq(documents.tenantId, tid), inArray(documents.status, ['active', 'archived']));
  const active = and(eq(documents.tenantId, tid), eq(documents.status, 'active'));
  const expiry = sql<Date>`coalesce(${documents.expiryDate}, ${documents.medicalCertificateValidUntil})`;
  const nowIso = sql`${now.toISOString()}::timestamptz`;
  const [[totals], byCategory, [{ unfiledCount }], unfiled, [exp], next] = await Promise.all([
    db
      .select({
        active: sql<number>`count(*) filter (where ${documents.status} = 'active')::int`,
        archived: sql<number>`count(*) filter (where ${documents.status} = 'archived')::int`,
        bytes: sql<number>`coalesce(sum(${documents.size}), 0)::float8`,
        confidential: sql<number>`count(*) filter (where ${documents.status} = 'active' and ${documents.isConfidential})::int`,
      })
      .from(documents)
      .where(live),
    db.select({ category: documents.category, n: count() }).from(documents).where(active).groupBy(documents.category),
    db.select({ unfiledCount: count() }).from(documents).where(and(active, isNull(documents.patientId))),
    db
      .select({ _id: documents.id, title: documents.title, documentCode: documents.documentCode, uploadDate: documents.uploadDate, category: documents.category })
      .from(documents)
      .where(and(active, isNull(documents.patientId)))
      .orderBy(desc(documents.uploadDate))
      .limit(4),
    db
      .select({
        expired: sql<number>`count(*) filter (where ${expiry} < ${nowIso})::int`,
        soon: sql<number>`count(*) filter (where ${expiry} >= ${nowIso})::int`,
      })
      .from(documents)
      .where(and(active, sql`${expiry} <= ${horizon.toISOString()}::timestamptz`)),
    db
      .select({
        _id: documents.id,
        title: documents.title,
        category: documents.category,
        expiry,
        patientName: sql<string | null>`(select p.first_name || ' ' || p.last_name from patients p join patient_tenants pt on pt.patient_id = p.id and pt.tenant_id = ${tid} where p.id = "documents"."patient_id")`,
      })
      .from(documents)
      .where(and(active, sql`${expiry} <= ${horizon.toISOString()}::timestamptz`))
      .orderBy(expiry)
      .limit(4),
  ]);
  return {
    active: totals?.active ?? 0,
    archived: totals?.archived ?? 0,
    bytes: Number(totals?.bytes ?? 0),
    confidential: totals?.confidential ?? 0,
    byCategory: Object.fromEntries(byCategory.map((r) => [r.category || 'other', r.n])),
    unfiled: { count: unfiledCount, newest: unfiled.map((u) => Object.fromEntries(Object.entries(u).filter(([, v]) => v != null))) },
    expiring: {
      expired: exp?.expired ?? 0,
      soon: exp?.soon ?? 0,
      next: next.map((x) => ({ _id: x._id, title: x.title, category: x.category, patientName: x.patientName ?? null, expiry: new Date(x.expiry) })),
    },
  };
}

/** Bytes of a clinic's files: documents not deleted, and the attachments it uploaded. */
export async function storageTotals(tenantId: string, db: DbOrTx = getDb()) {
  const tid = hex(tenantId)!;
  // Inline files keep their whole base64 body in `url`. substr() reads only the first bytes of a
  // TOASTed value (slice detoast), where LIKE would load and decompress every file on each call.
  const isData = (url: SQL | typeof documents.url) => sql`coalesce(substr(${url}, 1, 5), '') = 'data:'`;
  const [[docs], ...attachments] = await Promise.all([
    db
      .select({
        total: sql<number>`coalesce(sum(${documents.size}), 0)::float8`,
        // CASE fixes the order: the URL regex runs only on short (non-inline) URLs.
        cloudinary: sql<number>`coalesce(sum(${documents.size}) filter (where case when ${isData(documents.url)} then false
          else (${documents.metadata} ? 'cloudinaryPublicId' or coalesce(${documents.url}, '') ~ 'cloudinary\\.com') end), 0)::float8`,
      })
      .from(documents)
      .where(and(eq(documents.tenantId, tid), ne(documents.status, 'deleted'))),
    // Each clinic is charged for the patient files it uploaded.
    db
      .select({
        total: sql<number>`coalesce(sum(${patientAttachments.size}), 0)::float8`,
        base64: sql<number>`coalesce(sum(${patientAttachments.size}) filter (where ${isData(sql`${patientAttachments.url}`)}), 0)::float8`,
      })
      .from(patientAttachments)
      .where(
        and(
          eq(patientAttachments.tenantId, tid),
          sql`${patientAttachments.size} > 0`,
          sql`exists (select 1 from patient_tenants pt where pt.patient_id = "patient_attachments"."patient_id" and pt.tenant_id = ${tid})`
        )
      ),
    db
      .select({
        total: sql<number>`coalesce(sum(${visitAttachments.size}), 0)::float8`,
        base64: sql<number>`coalesce(sum(${visitAttachments.size}) filter (where ${isData(sql`${visitAttachments.url}`)}), 0)::float8`,
      })
      .from(visitAttachments)
      .innerJoin(visits, eq(visits.id, visitAttachments.visitId))
      .where(and(eq(visits.tenantId, tid), sql`${visitAttachments.size} > 0`)),
    db
      .select({
        total: sql<number>`coalesce(sum(${labResultAttachments.size}), 0)::float8`,
        base64: sql<number>`coalesce(sum(${labResultAttachments.size}) filter (where ${isData(sql`${labResultAttachments.url}`)}), 0)::float8`,
      })
      .from(labResultAttachments)
      .innerJoin(labResults, eq(labResults.id, labResultAttachments.labResultId))
      .where(and(eq(labResults.tenantId, tid), sql`${labResultAttachments.size} > 0`)),
  ]);
  return {
    documentsBytes: Number(docs?.total ?? 0),
    documentsCloudinaryBytes: Number(docs?.cloudinary ?? 0),
    attachments: attachments.map(([a]) => ({ total: Number(a?.total ?? 0), base64: Number(a?.base64 ?? 0) })),
  };
}

type Tally = { count: number; bytes: number };

/** Files by kind, by upload age (documents) and by status (documents), for storage analytics. */
export async function storageBreakdown(tenantId: string, now: Date, db: DbOrTx = getDb()) {
  const tid = hex(tenantId)!;
  const d30 = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const d90 = new Date(now.getTime() - 90 * 86_400_000).toISOString();
  const tally = (where?: SQL) => sql`jsonb_build_object('count', count(*) ${where ? sql`filter (where ${where})` : sql``}, 'bytes', coalesce(sum(size) ${where ? sql`filter (where ${where})` : sql``}, 0))`;
  const [docs] = [
    ...(await db.execute<Record<string, Tally>>(sql`
      select ${tally()} as all, ${tally(sql`upload_date >= ${d30}::timestamptz`)} as recent,
        ${tally(sql`upload_date >= ${d90}::timestamptz and upload_date < ${d30}::timestamptz`)} as old,
        ${tally(sql`upload_date < ${d90}::timestamptz`)} as "veryOld",
        ${tally(sql`status = 'active'`)} as active, ${tally(sql`status = 'archived'`)} as archived, ${tally(sql`status = 'deleted'`)} as deleted
      from documents where tenant_id = ${tid}`)),
  ];
  const one = async (q: SQL) => {
    const [r] = [...(await db.execute<{ count: string; bytes: string }>(q))];
    return { count: Number(r?.count ?? 0), bytes: Number(r?.bytes ?? 0) };
  };
  const [patientFiles, visitFiles, labFiles] = await Promise.all([
    one(sql`select count(*) as count, coalesce(sum(a.size), 0) as bytes from patient_attachments a
      where a.tenant_id = ${tid} and exists (select 1 from patient_tenants pt where pt.patient_id = a.patient_id and pt.tenant_id = ${tid})`),
    one(sql`select count(*) as count, coalesce(sum(a.size), 0) as bytes from visit_attachments a join visits v on v.id = a.visit_id where v.tenant_id = ${tid}`),
    one(sql`select count(*) as count, coalesce(sum(a.size), 0) as bytes from lab_result_attachments a join lab_results l on l.id = a.lab_result_id where l.tenant_id = ${tid}`),
  ]);
  const t = (k: string): Tally => ({ count: Number((docs as any)?.[k]?.count ?? 0), bytes: Number((docs as any)?.[k]?.bytes ?? 0) });
  return {
    documents: t('all'),
    patientAttachments: patientFiles,
    visitAttachments: visitFiles,
    labResultAttachments: labFiles,
    byAge: { recent: t('recent'), old: t('old'), veryOld: t('veryOld') },
    byStatus: { active: t('active'), archived: t('archived'), deleted: t('deleted') },
  };
}

/** Whether an appointment is the clinic's (a document link). */
export async function clinicAppointmentExists(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  const tid = hex(tenantId);
  const aid = hex(id);
  if (!tid || !aid) return false;
  const [row] = await db.select({ id: appointments.id }).from(appointments).where(and(eq(appointments.tenantId, tid), eq(appointments.id, aid))).limit(1);
  return !!row;
}
