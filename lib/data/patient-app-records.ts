import 'server-only';

import { and, count, desc, eq, gte, inArray, isNotNull, ne, not, notExists, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import {
  appointments,
  doctors,
  documents,
  invoices,
  labResults,
  prescriptions,
  referrals,
  specializations,
  surveys,
  users,
  visits,
} from '@/lib/db/schema';
import { inScope, selectPaths, type RecordScope } from '@/lib/data/patient-app';
import { visitDocs, type VisitDoc } from '@/lib/data/visits';
import { prescriptionDocs } from '@/lib/data/prescriptions';
import { labDocs } from '@/lib/data/lab-results';
import { referralFields } from '@/lib/data/referrals';
import { documentColumnsWithoutFile, documentFields } from '@/lib/data/documents';
import { invoiceDocs } from '@/lib/data/invoices';

/**
 * The patient app's record reads (Postgres): visits, vitals, prescriptions, lab results,
 * referrals, documents and invoices across a person's linked records (RecordScope), in the
 * Mongo lean shape the eMCR app reads. Field whitelists and hidden fields stay with the routes
 * (app/api/patients/me/_lib/*-fields.ts); these return full docs, with the patient-facing
 * populates done here.
 */

type Doc = Record<string, any>;
export type Page<T> = { docs: T[]; total: number };
type Paging = { skip: number; limit: number };

const id = (value: string) => value.toLowerCase();
const uniq = (ids: unknown[]) => [...new Set(ids.filter((v): v is string => typeof v === 'string' && isHexId(v)).map(id))];
// Mongo sorts a missing value lowest, so a descending sort puts it last.
const descLast = (column: unknown) => sql`${column} desc nulls last`;

/** `{ _id, name }` of each user, as `.populate({ select: 'name' })`. */
async function userNames(ids: string[], db: DbOrTx): Promise<Map<string, Doc>> {
  if (!ids.length) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids));
  return new Map(rows.map((u) => [u.id, u.name != null ? { _id: u.id, name: u.name } : { _id: u.id }]));
}

// ── Visits ───────────────────────────────────────────────────────────────────────────────

/** Drafts are a clinician's work in progress: never shown to the patient. */
const visibleVisit = (extra?: SQL) => and(ne(visits.status, 'draft'), extra);

/** The patient view of a visit doc: no signature image, staff notes, feedback token, reminder bookkeeping or file locations. */
function patientVisitDoc(doc: VisitDoc): VisitDoc {
  const { notes: _n, feedbackToken: _t, feedbackRequested: _r, followUpReminderSent: _s, followUpReminderClaimedAt: _c, ...rest } = doc;
  const out = rest as VisitDoc;
  if (out.digitalSignature && typeof out.digitalSignature === 'object') {
    const { signatureData: _sig, ...signature } = out.digitalSignature as Doc;
    out.digitalSignature = signature;
  }
  if (Array.isArray(out.attachments)) {
    out.attachments = (out.attachments as Doc[]).map(({ url: _u, gridFsId: _g, notes: _no, uploadedBy: _b, ...a }) => a);
  }
  return out;
}

async function visitViews(rows: (typeof visits.$inferSelect)[], db: DbOrTx): Promise<VisitDoc[]> {
  const docs = await visitDocs(rows, { attachments: true, links: true }, db);
  const names = await userNames(uniq(docs.map((d) => d.provider)), db);
  return docs.map((d) => patientVisitDoc({ ...d, ...(d.provider ? { provider: names.get(d.provider as string) ?? null } : {}) }));
}

export async function patientVisitPage(scope: RecordScope, page: Paging, db: DbOrTx = getDb()): Promise<Page<VisitDoc>> {
  const where = visibleVisit(inScope(visits.patientId, visits.tenantId, scope));
  const [rows, [{ total }]] = await Promise.all([
    db.select().from(visits).where(where).orderBy(desc(visits.date), desc(visits.id)).offset(page.skip).limit(page.limit),
    db.select({ total: count() }).from(visits).where(where),
  ]);
  return { docs: await visitViews(rows, db), total };
}

export async function patientVisit(scope: RecordScope, visitId: string, db: DbOrTx = getDb()): Promise<VisitDoc | null> {
  const [row] = await db
    .select()
    .from(visits)
    .where(visibleVisit(and(eq(visits.id, id(visitId)), inScope(visits.patientId, visits.tenantId, scope))));
  return row ? (await visitViews([row], db))[0] : null;
}

/** A visit of the patient's the clinic asked for feedback on (for the app's feedback form). */
export async function feedbackRequestedVisit(
  scope: RecordScope,
  visitId: string,
  db: DbOrTx = getDb()
): Promise<{ _id: string; tenantId: string | null; patient: string; date: Date } | null> {
  const [row] = await db
    .select({ _id: visits.id, tenantId: visits.tenantId, patient: visits.patientId, date: visits.date })
    .from(visits)
    .where(visibleVisit(and(eq(visits.id, id(visitId)), eq(visits.feedbackRequested, true), inScope(visits.patientId, visits.tenantId, scope))));
  return row ?? null;
}

export type PendingFeedbackVisit = { _id: string; date: Date; visitType: string; tenantId: string | null; provider: Doc | null };

/** Recent visits the clinic asked feedback on and that have no answer yet, newest first. */
export async function pendingFeedbackVisits(scope: RecordScope, since: Date, limit: number, db: DbOrTx = getDb()): Promise<PendingFeedbackVisit[]> {
  const rows = await db
    .select({ _id: visits.id, date: visits.date, visitType: visits.visitType, tenantId: visits.tenantId, providerId: visits.providerId })
    .from(visits)
    .where(
      visibleVisit(
        and(
          inScope(visits.patientId, visits.tenantId, scope),
          eq(visits.feedbackRequested, true),
          gte(visits.date, since),
          notExists(db.select({ one: sql`1` }).from(surveys).where(eq(surveys.visitId, sql.raw('"visits"."id"'))))
        )
      )
    )
    .orderBy(desc(visits.date), desc(visits.id))
    .limit(limit);
  const names = await userNames(uniq(rows.map((r) => r.providerId)), db);
  return rows.map(({ providerId, ...r }) => ({ ...r, provider: providerId ? names.get(providerId) ?? null : null }));
}

/** Visits with vitals, newest first (the vitals chart reverses them). */
export async function patientVitalsVisits(scope: RecordScope, limit: number, db: DbOrTx = getDb()) {
  return db
    .select({ _id: visits.id, date: visits.date, vitals: visits.vitals, visitType: visits.visitType, visitCode: visits.visitCode })
    .from(visits)
    .where(visibleVisit(and(inScope(visits.patientId, visits.tenantId, scope), isNotNull(visits.vitals))))
    .orderBy(desc(visits.date), desc(visits.id))
    .limit(limit);
}

// ── Prescriptions ────────────────────────────────────────────────────────────────────────

/**
 * Prescription docs with `prescribedBy` as `{ _id, name }` and `visit` as its header
 * (`{ _id, date, visitType, visitCode }`) when that visit is this person's, at a clinic in scope
 * and not a draft; otherwise null.
 */
async function prescriptionViews(rows: (typeof prescriptions.$inferSelect)[], scope: RecordScope, db: DbOrTx): Promise<Doc[]> {
  const docs = await prescriptionDocs(rows, db);
  const visitIds = uniq(docs.map((d) => d.visit));
  const [names, headers] = await Promise.all([
    userNames(uniq(docs.map((d) => d.prescribedBy)), db),
    visitIds.length
      ? db
          .select({ _id: visits.id, date: visits.date, visitType: visits.visitType, visitCode: visits.visitCode })
          .from(visits)
          .where(visibleVisit(and(inArray(visits.id, visitIds), inScope(visits.patientId, visits.tenantId, scope))))
      : Promise.resolve([]),
  ]);
  const headerOf = new Map(headers.map((v) => [v._id, Object.fromEntries(Object.entries(v).filter(([, x]) => x != null))]));
  return docs.map((d) => ({
    ...d,
    ...(d.prescribedBy ? { prescribedBy: names.get(d.prescribedBy as string) ?? null } : {}),
    ...(d.visit ? { visit: headerOf.get(d.visit as string) ?? null } : {}),
  }));
}

export async function patientPrescriptionPage(scope: RecordScope, page: Paging, db: DbOrTx = getDb()): Promise<Page<Doc>> {
  const where = inScope(prescriptions.patientId, prescriptions.tenantId, scope);
  const [rows, [{ total }]] = await Promise.all([
    db.select().from(prescriptions).where(where).orderBy(descLast(prescriptions.issuedAt), desc(prescriptions.id)).offset(page.skip).limit(page.limit),
    db.select({ total: count() }).from(prescriptions).where(where),
  ]);
  return { docs: await prescriptionViews(rows, scope, db), total };
}

export async function patientPrescription(scope: RecordScope, rxId: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  const [row] = await db
    .select()
    .from(prescriptions)
    .where(and(eq(prescriptions.id, id(rxId)), inScope(prescriptions.patientId, prescriptions.tenantId, scope)));
  return row ? (await prescriptionViews([row], scope, db))[0] : null;
}

export async function patientPrescriptionStatus(scope: RecordScope, rxId: string, db: DbOrTx = getDb()): Promise<{ _id: string; status: string } | null> {
  const [row] = await db
    .select({ _id: prescriptions.id, status: prescriptions.status })
    .from(prescriptions)
    .where(and(eq(prescriptions.id, id(rxId)), inScope(prescriptions.patientId, prescriptions.tenantId, scope)));
  return row ?? null;
}

/** Prescriptions issued since `since` (not cancelled), newest first, for the health summary. */
export async function summaryPrescriptions(patientIds: string[], tenantIds: string[] | null, since: Date, limit: number, db: DbOrTx = getDb()) {
  const rows = await db
    .select()
    .from(prescriptions)
    .where(
      and(
        inScope(prescriptions.patientId, prescriptions.tenantId, { patientIds, tenantIds }),
        ne(prescriptions.status, 'cancelled'),
        gte(prescriptions.issuedAt, since)
      )
    )
    .orderBy(descLast(prescriptions.issuedAt), desc(prescriptions.id))
    .limit(limit);
  const docs = await prescriptionDocs(rows, db);
  const names = await userNames(uniq(docs.map((d) => d.prescribedBy)), db);
  return docs.map((d) => ({
    _id: d._id,
    issuedAt: d.issuedAt,
    status: d.status,
    tenantId: d.tenantId as string | undefined,
    medications: d.medications,
    prescribedBy: d.prescribedBy ? (names.get(d.prescribedBy as string) ?? null) : undefined,
  }));
}

// ── Lab results ──────────────────────────────────────────────────────────────────────────

/** Completed by lab staff but not yet reviewed by a clinician: the patient learns of it after review. */
const visibleLab = (extra?: SQL) => and(or(sql`${labResults.awaitingReview} is null`, not(labResults.awaitingReview)), extra);

export async function patientLabPage(scope: RecordScope, page: Paging, db: DbOrTx = getDb()): Promise<Page<Doc>> {
  const where = visibleLab(inScope(labResults.patientId, labResults.tenantId, scope));
  const [rows, [{ total }]] = await Promise.all([
    db.select().from(labResults).where(where).orderBy(descLast(labResults.orderDate), desc(labResults.id)).offset(page.skip).limit(page.limit),
    db.select({ total: count() }).from(labResults).where(where),
  ]);
  return { docs: await labDocs(rows, { attachments: true }, db), total };
}

export async function patientLab(scope: RecordScope, labId: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  const [row] = await db
    .select()
    .from(labResults)
    .where(visibleLab(and(eq(labResults.id, id(labId)), inScope(labResults.patientId, labResults.tenantId, scope))));
  return row ? (await labDocs([row], { attachments: true }, db))[0] : null;
}

// ── Referrals ────────────────────────────────────────────────────────────────────────────

/** "A friend referred you" records are marketing, not medical, and name another patient. */
const medicalReferral = (extra?: SQL) => and(ne(referrals.type, 'patient_to_patient'), extra);

/**
 * Referral docs with both doctors as `{ _id, firstName, lastName, title?, specializationId?: { _id, name } }`
 * (null when gone) and the appointment as its header when it is this person's (else null).
 */
async function referralViews(rows: (typeof referrals.$inferSelect)[], patientIds: string[], db: DbOrTx): Promise<Doc[]> {
  const docs = rows.map(referralFields);
  const doctorIds = uniq(docs.flatMap((d) => [d.referringDoctor, d.receivingDoctor]));
  const apptIds = uniq(docs.map((d) => d.appointment));
  const [docRows, apptRows] = await Promise.all([
    doctorIds.length
      ? db
          .select({
            _id: doctors.id,
            firstName: doctors.firstName,
            lastName: doctors.lastName,
            title: doctors.title,
            specId: doctors.specializationId,
            specName: specializations.name,
          })
          .from(doctors)
          .leftJoin(specializations, eq(specializations.id, doctors.specializationId))
          .where(inArray(doctors.id, doctorIds))
      : Promise.resolve([]),
    apptIds.length && patientIds.length
      ? db
          .select({
            _id: appointments.id,
            appointmentCode: appointments.appointmentCode,
            appointmentDate: appointments.appointmentDate,
            appointmentTime: appointments.appointmentTime,
            scheduledAt: appointments.scheduledAt,
            status: appointments.status,
            modality: appointments.modality,
          })
          .from(appointments)
          .where(and(inArray(appointments.id, apptIds), inArray(appointments.patientId, patientIds.map(id))))
      : Promise.resolve([]),
  ]);
  const doctorOf = new Map(
    docRows.map(({ specId, specName, title, ...d }) => [
      d._id,
      {
        ...d,
        ...(title != null ? { title } : {}),
        // A specialization that is gone populates to null, as Mongoose did.
        ...(specId ? { specializationId: specName != null ? { _id: specId, name: specName } : null } : {}),
      },
    ])
  );
  const apptOf = new Map(apptRows.map((a) => [a._id, Object.fromEntries(Object.entries(a).filter(([, v]) => v != null))]));
  return docs.map((d) => ({
    ...d,
    ...(d.referringDoctor ? { referringDoctor: doctorOf.get(d.referringDoctor) ?? null } : {}),
    ...(d.receivingDoctor ? { receivingDoctor: doctorOf.get(d.receivingDoctor) ?? null } : {}),
    ...(d.appointment ? { appointment: apptOf.get(d.appointment) ?? null } : {}),
  }));
}

export async function patientReferralPage(scope: RecordScope, page: Paging, db: DbOrTx = getDb()): Promise<Page<Doc>> {
  const where = medicalReferral(inScope(referrals.patientId, referrals.tenantId, scope));
  const [rows, [{ total }]] = await Promise.all([
    db.select().from(referrals).where(where).orderBy(descLast(referrals.referredDate), desc(referrals.id)).offset(page.skip).limit(page.limit),
    db.select({ total: count() }).from(referrals).where(where),
  ]);
  return { docs: await referralViews(rows, scope.patientIds, db), total };
}

export async function patientReferral(scope: RecordScope, referralId: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  const [row] = await db
    .select()
    .from(referrals)
    .where(medicalReferral(and(eq(referrals.id, id(referralId)), inScope(referrals.patientId, referrals.tenantId, scope))));
  return row ? (await referralViews([row], scope.patientIds, db))[0] : null;
}

/** The fields that decide whether a referral has a letter (doctors left as ids). */
export async function patientReferralLetterFields(scope: RecordScope, referralId: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  const [row] = await db
    .select()
    .from(referrals)
    .where(medicalReferral(and(eq(referrals.id, id(referralId)), inScope(referrals.patientId, referrals.tenantId, scope))));
  return row ? selectPaths(referralFields(row), 'type status referringDoctor referringClinic referringContact.name receivingClinic') : null;
}

// ── Documents ────────────────────────────────────────────────────────────────────────────

/** Active and not confidential: what a patient may see of their documents. */
const visibleDocument = (extra?: SQL) => and(eq(documents.status, 'active'), eq(documents.isConfidential, false), extra);

export async function patientDocumentPage(
  scope: RecordScope,
  page: Paging & { category?: string | null },
  db: DbOrTx = getDb()
): Promise<Page<Doc>> {
  const where = visibleDocument(
    and(inScope(documents.patientId, documents.tenantId, scope), page.category ? sql`${documents.category} = ${page.category}` : undefined)
  );
  const [rows, [{ total }]] = await Promise.all([
    db.select(documentColumnsWithoutFile).from(documents).where(where).orderBy(desc(documents.uploadDate), desc(documents.id)).offset(page.skip).limit(page.limit),
    db.select({ total: count() }).from(documents).where(where),
  ]);
  return {
    docs: rows.map((r) => selectPaths(documentFields(r), 'documentCode title description category documentType filename size uploadDate')),
    total,
  };
}

/** The whole document (for its file), when it is the patient's and visible to them. */
export async function patientDocument(scope: RecordScope, documentId: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  const [row] = await db
    .select()
    .from(documents)
    .where(visibleDocument(and(eq(documents.id, id(documentId)), inScope(documents.patientId, documents.tenantId, scope))));
  return row ? documentFields(row) : null;
}

// ── Invoices ─────────────────────────────────────────────────────────────────────────────

const OPEN_STATUSES = ['unpaid', 'partial'] as const;

export async function patientInvoicePage(
  scope: RecordScope,
  page: Paging & { status?: string | null },
  db: DbOrTx = getDb()
): Promise<Page<Doc>> {
  const where = and(inScope(invoices.patientId, invoices.tenantId, scope), page.status ? sql`${invoices.status} = ${page.status}` : undefined);
  const [rows, [{ total }]] = await Promise.all([
    db.select().from(invoices).where(where).orderBy(desc(invoices.createdAt), desc(invoices.id)).offset(page.skip).limit(page.limit),
    db.select({ total: count() }).from(invoices).where(where),
  ]);
  return { docs: await invoiceDocs(rows, db), total };
}

/**
 * Outstanding balance across every open (unpaid/partial) invoice in scope: per invoice
 * total - payments, floored at 0 (the same rule as invoiceBalance()).
 */
export async function patientOutstandingSummary(scope: RecordScope, db: DbOrTx = getDb()): Promise<{ outstandingBalance: number; unpaidCount: number }> {
  // "invoices"."id" spelled out: a bare column inside the subquery would bind to invoice_payments.
  const paid = sql`coalesce((select sum(p.amount) from invoice_payments p where p.invoice_id = ${sql.raw('"invoices"."id"')}), 0)`;
  const [row] = await db
    .select({
      outstanding: sql<string | number>`coalesce(sum(greatest(0, coalesce(${invoices.total}, 0) - ${paid})), 0)`,
      n: count(),
    })
    .from(invoices)
    .where(and(inScope(invoices.patientId, invoices.tenantId, scope), inArray(invoices.status, [...OPEN_STATUSES])));
  return { outstandingBalance: Number(row?.outstanding ?? 0), unpaidCount: Number(row?.n ?? 0) };
}

export async function patientInvoice(scope: RecordScope, invoiceId: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  const [row] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id(invoiceId)), inScope(invoices.patientId, invoices.tenantId, scope)));
  return row ? (await invoiceDocs([row], db))[0] : null;
}
