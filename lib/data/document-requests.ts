import 'server-only';

import { and, asc, count, desc, eq, inArray, ne, or, isNull, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { documentRequests, patients, patientTenants, users, visits } from '@/lib/db/schema';

/**
 * Patients' document requests (`document_requests`): staff side. Replaces models/DocumentRequest
 * for the staff routes, the download and the seals. Reads come back in the Mongo lean shape
 * (`_id`, `patient`, `visit`, `decidedBy`, `abstractAuthor`), which the seal hashes rely on.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);

export type DocumentRequestRow = typeof documentRequests.$inferSelect;
export type DocumentRequestKind = DocumentRequestRow['kind'];
export type DocumentRequestStatus = DocumentRequestRow['status'];
/** A request in its Mongo field names (see documentRequestFields). */
export interface DocumentRequestDoc {
  [key: string]: any;
  _id: string;
  tenantId: string;
  patient: any;
  kind: DocumentRequestKind;
  status: DocumentRequestStatus;
  availableUntil?: Date | null;
}
type Doc = DocumentRequestDoc;

/** The stored fields under their Mongo names, links as id strings, empty fields left out. */
export function documentRequestFields(r: DocumentRequestRow): Doc {
  const doc: Record<string, any> = {
    _id: r.id,
    tenantId: r.tenantId,
    patient: r.patientId,
    kind: r.kind,
    requestCode: r.requestCode,
    purpose: r.purpose,
    purposeNote: r.purposeNote,
    visit: r.visitId,
    periodFrom: r.periodFrom,
    periodTo: r.periodTo,
    abstract: r.abstract,
    abstractAuthor: r.abstractAuthorId,
    abstractSavedAt: r.abstractSavedAt,
    status: r.status,
    decidedBy: r.decidedById,
    decidedAt: r.decidedAt,
    decisionNote: r.decisionNote,
    cutoff: r.cutoff,
    availableUntil: r.availableUntil,
    downloadCount: r.downloadCount,
    lastDownloadedAt: r.lastDownloadedAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
  for (const k of Object.keys(doc)) if (doc[k] === null || doc[k] === undefined) delete doc[k];
  return doc as Doc;
}

/** Fill in `decidedBy` and `abstractAuthor` as `{ _id, name }` (null when the user is gone). */
async function withUserNames(docs: Doc[], db: DbOrTx): Promise<Doc[]> {
  // Doc is a loose record; callers read the Mongo field names.
  const ids = [...new Set(docs.flatMap((d) => [d.decidedBy, d.abstractAuthor]).filter(Boolean))] as string[];
  const names = ids.length ? await db.select({ _id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : [];
  const byId = new Map(names.map((u) => [u._id, u]));
  return docs.map((d) => ({
    ...d,
    ...(d.decidedBy ? { decidedBy: byId.get(d.decidedBy) ?? null } : {}),
    ...(d.abstractAuthor ? { abstractAuthor: byId.get(d.abstractAuthor) ?? null } : {}),
  }));
}

/**
 * One request, with who decided it and who wrote its abstract by name. `tenantId` null = any
 * clinic (the patient's download link names the request only).
 */
export async function getDocumentRequest(
  tenantId: string | null,
  id: string,
  opts: { kind?: DocumentRequestKind; names?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<Doc | null> {
  const rid = hex(id);
  if (!rid || (tenantId !== null && !hex(tenantId))) return null;
  const [row] = await db
    .select()
    .from(documentRequests)
    .where(
      and(
        eq(documentRequests.id, rid),
        tenantId !== null ? eq(documentRequests.tenantId, hex(tenantId)!) : undefined,
        opts.kind ? eq(documentRequests.kind, opts.kind) : undefined
      )
    )
    .limit(1);
  if (!row) return null;
  const doc = documentRequestFields(row);
  return opts.names === false ? doc : (await withUserNames([doc], db))[0];
}

/**
 * The staff list: requests with a status (and kind), pending ones oldest first, the rest newest
 * first, with the clinic's patient, the certificate's visit and the deciders by name.
 */
export async function listDocumentRequests(
  tenantId: string,
  filter: { status: DocumentRequestStatus; kind?: DocumentRequestKind; limit: number },
  db: DbOrTx = getDb()
) {
  const tid = hex(tenantId)!;
  const rows = await db
    .select()
    .from(documentRequests)
    .where(and(eq(documentRequests.tenantId, tid), eq(documentRequests.status, filter.status), filter.kind ? eq(documentRequests.kind, filter.kind) : undefined))
    .orderBy(filter.status === 'pending' ? asc(documentRequests.createdAt) : desc(documentRequests.createdAt), asc(documentRequests.id))
    .limit(filter.limit);
  const docs = await withUserNames(rows.map(documentRequestFields), db);
  const patientIds = [...new Set(rows.map((r) => r.patientId))];
  const visitIds = [...new Set(rows.map((r) => r.visitId).filter((v): v is string => !!v))];
  const [ps, vs] = await Promise.all([
    patientIds.length
      ? db
          .select({ _id: patients.id, firstName: patients.firstName, lastName: patients.lastName, patientCode: patients.patientCode, dateOfBirth: patients.dateOfBirth })
          .from(patients)
          .innerJoin(patientTenants, and(eq(patientTenants.patientId, patients.id), eq(patientTenants.tenantId, tid)))
          .where(inArray(patients.id, patientIds))
      : [],
    visitIds.length
      ? db
          .select({
            _id: visits.id,
            visitCode: visits.visitCode,
            date: visits.date,
            status: visits.status,
            provider: users.name,
            followUpInstructions: visits.treatmentPlanFollowUpInstructions,
          })
          .from(visits)
          .leftJoin(users, eq(users.id, visits.providerId))
          .where(and(eq(visits.tenantId, tid), inArray(visits.id, visitIds)))
      : [],
  ]);
  const patientOf = new Map(ps.map((p) => [p._id, p]));
  const visitOf = new Map(vs.map((v) => [v._id, v]));
  return docs.map((d): Doc => ({ ...d, patient: patientOf.get(d.patient) ?? null, visit: d.visit ? visitOf.get(d.visit) ?? null : null }));
}

export async function pendingDocumentRequestCount(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [{ n }] = await db
    .select({ n: count() })
    .from(documentRequests)
    .where(and(eq(documentRequests.tenantId, hex(tenantId)!), eq(documentRequests.status, 'pending')));
  return n;
}

/** Whether the patient's record at the clinic still exists and is active. */
export async function clinicPatientActive(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const tid = hex(tenantId);
  const pid = hex(patientId);
  if (!tid || !pid) return false;
  const [row] = await db
    .select({ id: patients.id })
    .from(patients)
    .innerJoin(patientTenants, and(eq(patientTenants.patientId, patients.id), eq(patientTenants.tenantId, tid)))
    .where(and(eq(patients.id, pid), or(ne(patients.active, false), isNull(patients.active))))
    .limit(1);
  return !!row;
}

/** Move a request on from `fromStatus` (release, decline, revoke); null when it was already handled. */
export async function decideDocumentRequest(
  tenantId: string,
  id: string,
  fromStatus: DocumentRequestStatus,
  set: { status: DocumentRequestStatus; decidedById: string; decidedAt: Date; decisionNote?: string; cutoff?: Date; availableUntil?: Date },
  db: DbOrTx = getDb()
): Promise<DocumentRequestRow | null> {
  const [row] = await db
    .update(documentRequests)
    .set({ ...set, decidedById: hex(set.decidedById), updatedAt: new Date() })
    .where(and(eq(documentRequests.tenantId, hex(tenantId)!), eq(documentRequests.id, hex(id)!), eq(documentRequests.status, fromStatus)))
    .returning();
  return row ?? null;
}

/** Save a pending request's abstract; false once it was answered. */
export async function saveClinicalAbstract(
  tenantId: string,
  id: string,
  abstract: DocumentRequestRow['abstract'],
  authorId: string,
  savedAt: Date,
  db: DbOrTx = getDb()
): Promise<boolean> {
  const rows = await db
    .update(documentRequests)
    .set({ abstract, abstractAuthorId: hex(authorId), abstractSavedAt: savedAt, updatedAt: new Date() })
    .where(
      and(
        eq(documentRequests.tenantId, hex(tenantId)!),
        eq(documentRequests.id, hex(id)!),
        eq(documentRequests.kind, 'clinical_abstract'),
        eq(documentRequests.status, 'pending')
      )
    )
    .returning({ id: documentRequests.id });
  return rows.length > 0;
}

/** Count a download of a released document. */
export async function noteDocumentRequestDownload(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(documentRequests)
    .set({ downloadCount: sql`${documentRequests.downloadCount} + 1`, lastDownloadedAt: new Date() })
    .where(eq(documentRequests.id, hex(id)!));
}
