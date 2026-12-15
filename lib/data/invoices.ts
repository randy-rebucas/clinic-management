import 'server-only';

import { and, asc, count, desc, eq, gt, gte, ilike, inArray, isNotNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { nextSequence, formatCode } from '@/lib/db/counters';
import { patientInTenant } from '@/lib/db/scope';
import { likeText } from '@/lib/db/search';
import {
  doctors,
  invoiceDiscounts,
  invoiceItems,
  invoicePayLinks,
  invoicePaymentClaims,
  invoicePayments,
  invoices,
  patients,
  services,
  users,
  visits,
  type InvoiceBilledTo,
  type InvoiceTaxBreakdown,
} from '@/lib/db/schema';

/**
 * Patient invoices (Postgres). Replaces models/Invoice for the staff billing routes, the billing
 * automations and the invoice blocks of the visit, patient and doctor pages.
 *
 * API shape: what Mongoose `.lean()` gave. `_id`; the refs under their Mongo names (`patient`,
 * `visit`, `professionalFeeDoctor`, `createdBy`); the flattened `philhealth_*`, `insurance_*` and
 * `bir_*` columns re-nested as `philhealth`, `insurance` and `bir` (left out when empty);
 * `items`, `discounts` and `payments` always arrays (items without `_id`, as in Mongo);
 * `payLinks` and `paymentClaims` only when the invoice has some. A null column is left out.
 */

export type InvoiceRow = typeof invoices.$inferSelect;
export type InvoiceStatus = InvoiceRow['status'];
export type InvoiceDoc = Record<string, any> & {
  _id: string;
  status: InvoiceStatus;
  items: Record<string, any>[];
  discounts: Record<string, any>[];
  payments: Record<string, any>[];
};
type ItemRow = typeof invoiceItems.$inferSelect;
type DiscountRow = typeof invoiceDiscounts.$inferSelect;
type PaymentRow = typeof invoicePayments.$inferSelect;
type PayLinkRow = typeof invoicePayLinks.$inferSelect;
type ClaimRow = typeof invoicePaymentClaims.$inferSelect;

export const OPEN_INVOICE_STATUSES: InvoiceStatus[] = ['unpaid', 'partial'];
/** Within this of zero a balance counts as settled (half a centavo). */
export const PAYMENT_EPSILON = 0.005;

const lower = (id: string) => id.toLowerCase();
const hexIds = (ids: unknown[]) => [...new Set(ids.map((id) => lower(String(id ?? ''))).filter(isHexId))];
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

function compact(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}
const orUndefined = (o: Record<string, unknown>) => (Object.keys(o).length ? o : undefined);

// â”€â”€ Shape â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export type InvoiceChildren = {
  items?: ItemRow[];
  discounts?: DiscountRow[];
  payments?: PaymentRow[];
  payLinks?: PayLinkRow[];
  paymentClaims?: ClaimRow[];
};

const itemDoc = (i: ItemRow) =>
  compact({
    serviceId: i.serviceId,
    code: i.code,
    description: i.description,
    category: i.category,
    quantity: i.quantity,
    unitPrice: i.unitPrice,
    total: i.total,
    vatClass: i.vatClass,
  });

const discountDoc = (d: DiscountRow) =>
  compact({ _id: d.id, type: d.type, reason: d.reason, idNumber: d.idNumber, percentage: d.percentage, amount: d.amount, appliedBy: d.appliedById });

export const paymentDoc = (p: PaymentRow) =>
  compact({
    _id: p.id,
    method: p.method,
    amount: p.amount,
    date: p.date,
    receiptNo: p.receiptNo,
    referenceNo: p.referenceNo,
    processedBy: p.processedById,
    notes: p.notes,
    accountId: p.accountId,
    refundedAt: p.refundedAt,
    refundedAmount: p.refundedAmount,
  });

const payLinkDoc = (l: PayLinkRow) => compact({ checkoutId: l.checkoutId, accountId: l.accountId, provider: l.provider, amount: l.amount, createdAt: l.createdAt });

export const paymentClaimDoc = (c: ClaimRow) =>
  compact({
    _id: c.id,
    accountId: c.accountId,
    method: c.method,
    amount: c.amount,
    referenceNo: c.referenceNo,
    payerName: c.payerName,
    note: c.note,
    status: c.status,
    submittedAt: c.submittedAt,
    decidedAt: c.decidedAt,
    decidedBy: c.decidedById,
    reason: c.reason,
  });

export function philhealthOf(row: Partial<InvoiceRow>): Record<string, any> | undefined {
  return orUndefined(
    compact({
      pin: row.philhealthPin,
      relationship: row.philhealthRelationship,
      memberName: row.philhealthMemberName,
      caseRate: row.philhealthCaseRateId,
      caseRateCode: row.philhealthCaseRateCode,
      caseRateDescription: row.philhealthCaseRateDescription,
      hciAmount: row.philhealthHciAmount,
      pfAmount: row.philhealthPfAmount,
      amount: row.philhealthAmount,
      servedOn: row.philhealthServedOn,
      status: row.philhealthStatus,
      claimNumber: row.philhealthClaimNumber,
      filedAt: row.philhealthFiledAt,
      paidAt: row.philhealthPaidAt,
      paidAmount: row.philhealthPaidAmount,
      withheldAmount: row.philhealthWithheldAmount,
      note: row.philhealthNote,
      returnedAt: row.philhealthReturnedAt,
      deniedAt: row.philhealthDeniedAt,
    })
  );
}

export function insuranceOf(row: Partial<InvoiceRow>): Record<string, any> | undefined {
  return orUndefined(
    compact({
      provider: row.insuranceProvider,
      policyNumber: row.insurancePolicyNumber,
      memberId: row.insuranceMemberId,
      coverageType: row.insuranceCoverageType,
      coverageAmount: row.insuranceCoverageAmount,
      claimNumber: row.insuranceClaimNumber,
      status: row.insuranceStatus,
      notes: row.insuranceNotes,
      hmo: row.insuranceHmoId,
      loaNumber: row.insuranceLoaNumber,
      loaDate: row.insuranceLoaDate,
      batch: row.insuranceBatchId,
      submittedAt: row.insuranceSubmittedAt,
      paidAmount: row.insurancePaidAmount,
      withheldAmount: row.insuranceWithheldAmount,
      denialReason: row.insuranceDenialReason,
    })
  );
}

export function birOf(row: Partial<InvoiceRow>): Record<string, any> | undefined {
  return orUndefined(compact({ serialNo: row.birSerialNo, issuedAt: row.birIssuedAt, issuedBy: row.birIssuedById, lockAt: row.birLockAt }));
}

const TOP_LEVEL: Partial<Record<keyof InvoiceRow, string>> = {
  id: '_id',
  tenantId: 'tenantId',
  patientId: 'patient',
  billedTo: 'billedTo',
  visitId: 'visit',
  invoiceNumber: 'invoiceNumber',
  subtotal: 'subtotal',
  professionalFee: 'professionalFee',
  professionalFeeDoctorId: 'professionalFeeDoctor',
  professionalFeeType: 'professionalFeeType',
  professionalFeeNotes: 'professionalFeeNotes',
  tax: 'tax',
  total: 'total',
  taxBreakdown: 'taxBreakdown',
  outstandingBalance: 'outstandingBalance',
  totalPaid: 'totalPaid',
  status: 'status',
  archived: 'archived',
  archivedAt: 'archivedAt',
  paymentRemindersSent: 'paymentRemindersSent',
  createdById: 'createdBy',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
};

/** The API shape of a row; children (when given) as arrays. A partial row gives a partial doc. */
export function invoiceDoc(row: Partial<InvoiceRow>, children?: InvoiceChildren): InvoiceDoc {
  const doc: Record<string, any> = {};
  for (const [key, name] of Object.entries(TOP_LEVEL)) {
    const value = row[key as keyof InvoiceRow];
    if (value !== null && value !== undefined) doc[name!] = value;
  }
  const philhealth = philhealthOf(row);
  if (philhealth) doc.philhealth = philhealth;
  const insurance = insuranceOf(row);
  if (insurance) doc.insurance = insurance;
  const bir = birOf(row);
  if (bir) doc.bir = bir;
  if (children) {
    doc.items = (children.items ?? []).map(itemDoc);
    doc.discounts = (children.discounts ?? []).map(discountDoc);
    doc.payments = (children.payments ?? []).map(paymentDoc);
    if (children.payLinks?.length) doc.payLinks = children.payLinks.map(payLinkDoc);
    if (children.paymentClaims?.length) doc.paymentClaims = children.paymentClaims.map(paymentClaimDoc);
  }
  return doc as InvoiceDoc;
}

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

/** Docs for rows, with every child list. */
export async function invoiceDocs(rows: InvoiceRow[], db: DbOrTx = getDb()): Promise<InvoiceDoc[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [items, discounts, payments, payLinks, claims] = await Promise.all([
    db.select().from(invoiceItems).where(inArray(invoiceItems.invoiceId, ids)).orderBy(asc(invoiceItems.position)),
    db.select().from(invoiceDiscounts).where(inArray(invoiceDiscounts.invoiceId, ids)).orderBy(asc(invoiceDiscounts.position)),
    db.select().from(invoicePayments).where(inArray(invoicePayments.invoiceId, ids)).orderBy(asc(invoicePayments.position)),
    db.select().from(invoicePayLinks).where(inArray(invoicePayLinks.invoiceId, ids)).orderBy(asc(invoicePayLinks.createdAt), asc(invoicePayLinks.id)),
    db.select().from(invoicePaymentClaims).where(inArray(invoicePaymentClaims.invoiceId, ids)).orderBy(asc(invoicePaymentClaims.submittedAt), asc(invoicePaymentClaims.id)),
  ]);
  const by = {
    items: groupBy(items, (r) => r.invoiceId),
    discounts: groupBy(discounts, (r) => r.invoiceId),
    payments: groupBy(payments, (r) => r.invoiceId),
    payLinks: groupBy(payLinks, (r) => r.invoiceId),
    claims: groupBy(claims, (r) => r.invoiceId),
  };
  return rows.map((r) =>
    invoiceDoc(r, {
      items: by.items.get(r.id),
      discounts: by.discounts.get(r.id),
      payments: by.payments.get(r.id),
      payLinks: by.payLinks.get(r.id),
      paymentClaims: by.claims.get(r.id),
    })
  );
}

// â”€â”€ Populating â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export type InvoicePatientField = 'firstName' | 'lastName' | 'patientCode' | 'email' | 'phone' | 'dateOfBirth' | 'address';

export type InvoicePopulateOptions = {
  /** Patient fields; the patient is null when not this clinic's. False leaves the id. */
  patientFields?: InvoicePatientField[] | false;
  /** Visit fields; the visit is null when not this clinic's. False leaves the id. */
  visitFields?: ('visitCode' | 'date' | 'visitType')[] | false;
  /** professionalFeeDoctor fields (this clinic's doctors only). */
  doctorFields?: ('firstName' | 'lastName')[] | false;
  /** createdBy fields. */
  creatorFields?: ('name' | 'email')[] | false;
  /** payments[].processedBy as { _id, name }. */
  processedBy?: boolean;
  /** items[].serviceId as this clinic's service (name code category unitPrice). */
  services?: boolean;
};

/** Replaces ref ids with their records, as Mongoose's populate (with `match` on the clinic). */
export async function populateInvoices(
  tenantId: string,
  docs: InvoiceDoc[],
  opts: InvoicePopulateOptions,
  db: DbOrTx = getDb()
): Promise<InvoiceDoc[]> {
  if (!docs.length) return docs;
  const ids = (key: string) => hexIds(docs.map((d) => d[key]));
  const patientFields = opts.patientFields || [];
  const visitFields = opts.visitFields || [];
  const doctorFields = opts.doctorFields || [];
  const creatorFields = opts.creatorFields || [];
  const patientIds = patientFields.length ? ids('patient') : [];
  const visitIds = visitFields.length ? ids('visit') : [];
  const doctorIds = doctorFields.length ? ids('professionalFeeDoctor') : [];
  const userIds = hexIds([
    ...(creatorFields.length ? docs.map((d) => d.createdBy) : []),
    ...(opts.processedBy ? docs.flatMap((d) => (d.payments ?? []).map((p: any) => p.processedBy)) : []),
  ]);
  const serviceIds = opts.services ? hexIds(docs.flatMap((d) => (d.items ?? []).map((i: any) => i.serviceId))) : [];

  const [pts, vs, docsRows, us, svcs] = await Promise.all([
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
            street: patients.addressStreet,
            city: patients.addressCity,
            state: patients.addressState,
            zipCode: patients.addressZipCode,
          })
          .from(patients)
          .where(patientInTenant(tenantId, inArray(patients.id, patientIds)))
          .then((rows) =>
            rows.map(({ street, city, state, zipCode, ...r }) => ({ ...r, address: orUndefined(compact({ street, city, state, zipCode })) }))
          )
      : Promise.resolve([]),
    visitIds.length
      ? db
          .select({ id: visits.id, visitCode: visits.visitCode, date: visits.date, visitType: visits.visitType })
          .from(visits)
          .where(and(eq(visits.tenantId, tenantId), inArray(visits.id, visitIds)))
      : Promise.resolve([]),
    doctorIds.length
      ? db
          .select({ id: doctors.id, firstName: doctors.firstName, lastName: doctors.lastName })
          .from(doctors)
          .where(and(eq(doctors.tenantId, tenantId), inArray(doctors.id, doctorIds)))
      : Promise.resolve([]),
    userIds.length ? db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, userIds)) : Promise.resolve([]),
    serviceIds.length
      ? db
          .select({ id: services.id, name: services.name, code: services.code, category: services.category, unitPrice: services.unitPrice })
          .from(services)
          .where(and(eq(services.tenantId, tenantId), inArray(services.id, serviceIds)))
      : Promise.resolve([]),
  ]);

  const pick = <T extends { id: string }>(rows: T[], fields: readonly string[]) =>
    new Map(
      rows.map((r) => {
        const out: Record<string, unknown> = { _id: r.id };
        for (const f of fields) if ((r as Record<string, unknown>)[f] != null) out[f] = (r as Record<string, unknown>)[f];
        return [r.id, out];
      })
    );
  const patientMap = pick(pts, patientFields);
  const visitMap = pick(vs, visitFields);
  const doctorMap = pick(docsRows, doctorFields);
  const creatorMap = pick(us, creatorFields);
  const processorMap = pick(us, ['name']);
  const serviceMap = pick(svcs, ['name', 'code', 'category', 'unitPrice']);

  for (const doc of docs) {
    if (patientFields.length && doc.patient) doc.patient = patientMap.get(doc.patient) ?? null;
    if (visitFields.length && doc.visit) doc.visit = visitMap.get(doc.visit) ?? null;
    if (doctorFields.length && doc.professionalFeeDoctor) doc.professionalFeeDoctor = doctorMap.get(doc.professionalFeeDoctor) ?? null;
    if (creatorFields.length && doc.createdBy) doc.createdBy = creatorMap.get(doc.createdBy) ?? null;
    if (opts.processedBy) for (const p of doc.payments ?? []) if (p.processedBy) p.processedBy = processorMap.get(p.processedBy) ?? null;
    if (opts.services) {
      doc.items = (doc.items ?? []).map((i: any) => (i.serviceId && serviceMap.has(i.serviceId) ? { ...i, serviceId: serviceMap.get(i.serviceId) } : i));
    }
  }
  return docs;
}

/** What the invoice routes return after a write: patient (firstName lastName patientCode email phone), visit (visitCode date), createdBy (name email). */
export const AFTER_WRITE: InvoicePopulateOptions = {
  patientFields: ['firstName', 'lastName', 'patientCode', 'email', 'phone'],
  visitFields: ['visitCode', 'date'],
  creatorFields: ['name', 'email'],
};

// â”€â”€ Reading â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export async function getInvoiceRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<InvoiceRow | null> {
  if (!isHexId(lower(String(id)))) return null;
  const [row] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, lower(String(id)))));
  return row ?? null;
}

/** One of this clinic's invoices with its children; populated when `populate` is given. */
export async function getInvoice(tenantId: string, id: string, populate?: InvoicePopulateOptions, db: DbOrTx = getDb()): Promise<InvoiceDoc | null> {
  const row = await getInvoiceRow(tenantId, id, db);
  if (!row) return null;
  const [doc] = await invoiceDocs([row], db);
  if (populate) await populateInvoices(tenantId, [doc], populate, db);
  return doc;
}

/** An invoice for its receipt seal (issuing or verifying, so maybe without a clinic), with its children. */
export async function getInvoiceForSeal(tenantId: string | null, id: string, db: DbOrTx = getDb()): Promise<InvoiceDoc | null> {
  if (!tenantId || !isHexId(lower(String(id)))) return null;
  return getInvoice(tenantId, id, undefined, db);
}

export async function invoiceExists(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(lower(String(id)))) return false;
  const [row] = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, lower(String(id)))))
    .limit(1);
  return !!row;
}

export type InvoiceListQuery = {
  patientId?: string;
  visitId?: string;
  statuses?: InvoiceStatus[];
  /** createdAt range (aging buckets). */
  createdAfter?: Date;
  createdUpTo?: Date;
  /** Invoice number, or the name / code / phone of a patient of this clinic. */
  search?: string;
};

function listFilter(tenantId: string, q: InvoiceListQuery): SQL {
  const where: (SQL | undefined)[] = [eq(invoices.tenantId, tenantId)];
  if (q.patientId) where.push(eq(invoices.patientId, lower(q.patientId)));
  if (q.visitId) where.push(eq(invoices.visitId, lower(q.visitId)));
  if (q.statuses) where.push(inArray(invoices.status, q.statuses));
  if (q.createdAfter) where.push(gt(invoices.createdAt, q.createdAfter));
  if (q.createdUpTo) where.push(lte(invoices.createdAt, q.createdUpTo));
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
    where.push(or(ilike(invoices.invoiceNumber, pattern), inArray(invoices.patientId, matching)));
  }
  return and(...where)!;
}

/** One page of the invoices list: list fields only, newest first, with the total. */
export async function listInvoicePage(
  tenantId: string,
  q: InvoiceListQuery,
  page: { limit: number; offset: number },
  db: DbOrTx = getDb()
): Promise<{ rows: InvoiceDoc[]; total: number }> {
  const where = listFilter(tenantId, q);
  const [rows, [{ n }]] = await Promise.all([
    db
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        patientId: invoices.patientId,
        visitId: invoices.visitId,
        total: invoices.total,
        totalPaid: invoices.totalPaid,
        outstandingBalance: invoices.outstandingBalance,
        status: invoices.status,
        createdAt: invoices.createdAt,
      })
      .from(invoices)
      .where(where)
      .orderBy(desc(invoices.createdAt), desc(invoices.id))
      .limit(page.limit)
      .offset(page.offset),
    db.select({ n: count() }).from(invoices).where(where),
  ]);
  const docs = rows.map((r) => invoiceDoc(r));
  await populateInvoices(tenantId, docs, { patientFields: ['firstName', 'lastName', 'patientCode'], visitFields: ['visitCode'] }, db);
  return { rows: docs, total: n };
}

/** Whole invoices (with children), newest first, populated as asked. */
export async function listInvoices(
  tenantId: string,
  q: InvoiceListQuery,
  opts: { limit: number; populate?: InvoicePopulateOptions },
  db: DbOrTx = getDb()
): Promise<InvoiceDoc[]> {
  const rows = await db
    .select()
    .from(invoices)
    .where(listFilter(tenantId, q))
    .orderBy(desc(invoices.createdAt), desc(invoices.id))
    .limit(opts.limit);
  const docs = await invoiceDocs(rows, db);
  if (opts.populate) await populateInvoices(tenantId, docs, opts.populate, db);
  return docs;
}

/** What a patient still owes on this clinic's open invoices, leaving out one invoice. */
export async function openBalanceOf(
  tenantId: string,
  patientId: string,
  exceptInvoiceId?: string,
  db: DbOrTx = getDb()
): Promise<{ amount: number; count: number }> {
  if (!isHexId(lower(String(patientId)))) return { amount: 0, count: 0 };
  const [row] = await db
    .select({ amount: sql<string>`coalesce(sum(${invoices.outstandingBalance}), 0)`, n: count() })
    .from(invoices)
    .where(
      and(
        eq(invoices.tenantId, tenantId),
        eq(invoices.patientId, lower(String(patientId))),
        inArray(invoices.status, OPEN_INVOICE_STATUSES),
        exceptInvoiceId ? ne(invoices.id, lower(exceptInvoiceId)) : undefined
      )
    );
  return { amount: round2(Number(row?.amount ?? 0)), count: row?.n ?? 0 };
}

/** A patient's open invoices at this clinic (list fields), newest first. */
export async function patientOpenInvoices(tenantId: string, patientId: string, limit = 20, db: DbOrTx = getDb()) {
  if (!isHexId(lower(String(patientId)))) return [];
  return db
    .select({
      _id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      total: invoices.total,
      createdAt: invoices.createdAt,
      outstandingBalance: invoices.outstandingBalance,
      status: invoices.status,
      visitId: invoices.visitId,
    })
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.patientId, lower(String(patientId))), inArray(invoices.status, OPEN_INVOICE_STATUSES)))
    .orderBy(desc(invoices.createdAt), desc(invoices.id))
    .limit(limit);
}

/** The invoice of each of these visits (the first one made, when a visit has more). */
export async function invoicesForVisits(tenantId: string, visitIds: string[], db: DbOrTx = getDb()): Promise<Map<string, InvoiceRow>> {
  const ids = hexIds(visitIds);
  if (!ids.length) return new Map();
  const rows = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), inArray(invoices.visitId, ids)))
    .orderBy(asc(invoices.createdAt), asc(invoices.id));
  const out = new Map<string, InvoiceRow>();
  for (const r of rows) if (r.visitId && !out.has(r.visitId)) out.set(r.visitId, r);
  return out;
}

/** The invoice made for a visit, or null. */
export async function invoiceForVisit(tenantId: string, visitId: string, db: DbOrTx = getDb()): Promise<InvoiceRow | null> {
  return (await invoicesForVisits(tenantId, [visitId], db)).get(lower(String(visitId))) ?? null;
}

/** The HMO card on the patient's latest invoice that had one. */
export async function lastInsuranceOf(tenantId: string, patientId: string, db: DbOrTx = getDb()) {
  if (!isHexId(lower(String(patientId)))) return null;
  const [row] = await db
    .select({ hmo: invoices.insuranceHmoId, provider: invoices.insuranceProvider, memberId: invoices.insuranceMemberId, policyNumber: invoices.insurancePolicyNumber })
    .from(invoices)
    .where(
      and(
        eq(invoices.tenantId, tenantId),
        eq(invoices.patientId, lower(String(patientId))),
        isNotNull(invoices.insuranceProvider),
        ne(invoices.insuranceProvider, '')
      )
    )
    .orderBy(desc(invoices.createdAt), desc(invoices.id))
    .limit(1);
  return row ?? null;
}

/** The patient record's billing block: the latest invoices and the all-time sums. */
export async function patientBillingSummary(tenantId: string, patientId: string, recent: number, db: DbOrTx = getDb()) {
  const scope = and(eq(invoices.tenantId, tenantId), eq(invoices.patientId, lower(String(patientId))));
  const open = sql`${invoices.status} in ('unpaid', 'partial')`;
  const [items, [sum]] = await Promise.all([
    db
      .select({
        _id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        createdAt: invoices.createdAt,
        status: invoices.status,
        total: invoices.total,
        totalPaid: invoices.totalPaid,
        outstandingBalance: invoices.outstandingBalance,
      })
      .from(invoices)
      .where(scope)
      .orderBy(desc(invoices.createdAt), desc(invoices.id))
      .limit(recent),
    db
      .select({
        n: count(),
        billed: sql<string>`coalesce(sum(case when ${invoices.status} = 'refunded' then 0 else coalesce(${invoices.total}, 0) end), 0)`,
        paid: sql<string>`coalesce(sum(coalesce(${invoices.totalPaid}, 0)), 0)`,
        outstanding: sql<string>`coalesce(sum(case when ${open} then coalesce(${invoices.outstandingBalance}, coalesce(${invoices.total}, 0) - coalesce(${invoices.totalPaid}, 0)) else 0 end), 0)`,
        unpaid: sql<number>`count(*) filter (where ${open})`.mapWith(Number),
      })
      .from(invoices)
      .where(scope),
  ]);
  return {
    items: items.map((i) => compact(i)),
    total: sum?.n ?? 0,
    billed: Number(sum?.billed ?? 0),
    paid: Number(sum?.paid ?? 0),
    outstanding: Math.max(0, Number(sum?.outstanding ?? 0)),
    unpaidCount: sum?.unpaid ?? 0,
  };
}

export type AgingBucket = { key: string; upTo?: Date; after?: Date };

/**
 * The invoices page figures: open balances per aging bucket, invoices by status (all time), and
 * money billed and collected per clinic-local day since `from` (refunded invoices left out).
 */
export async function invoiceInsights(
  tenantId: string,
  opts: { buckets: AgingBucket[]; from: Date; tz: string },
  db: DbOrTx = getDb()
) {
  const scope = eq(invoices.tenantId, tenantId);
  const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;
  const branches = opts.buckets.map((b) => {
    const conds = [b.upTo ? sql`${invoices.createdAt} <= ${ts(b.upTo)}` : sql`true`, b.after ? sql`${invoices.createdAt} > ${ts(b.after)}` : sql`true`];
    return sql`when ${sql.join(conds, sql` and `)} then ${b.key}`;
  });
  const bucket = sql<string>`case ${sql.join(branches, sql` `)} else ${opts.buckets[0]?.key ?? ''} end`;
  const billedDay = sql<string>`to_char(${invoices.createdAt} at time zone ${opts.tz}, 'YYYY-MM-DD')`;
  const paidDay = sql<string>`to_char(${invoicePayments.date} at time zone ${opts.tz}, 'YYYY-MM-DD')`;
  const [openRows, statusRows, billedRows, collectedRows] = await Promise.all([
    db
      .select({ key: bucket, amount: sql<string>`coalesce(sum(${invoices.outstandingBalance}), 0)`, n: count() })
      .from(invoices)
      .where(and(scope, inArray(invoices.status, OPEN_INVOICE_STATUSES)))
      .groupBy(sql`1`),
    db.select({ status: invoices.status, n: count() }).from(invoices).where(scope).groupBy(invoices.status),
    db
      .select({ day: billedDay, amount: sql<string>`coalesce(sum(${invoices.total}), 0)` })
      .from(invoices)
      .where(and(scope, ne(invoices.status, 'refunded'), gte(invoices.createdAt, opts.from)))
      .groupBy(sql`1`),
    db
      .select({ day: paidDay, amount: sql<string>`coalesce(sum(${invoicePayments.amount}), 0)` })
      .from(invoicePayments)
      .innerJoin(invoices, eq(invoices.id, invoicePayments.invoiceId))
      .where(and(scope, ne(invoices.status, 'refunded'), gte(invoicePayments.date, opts.from)))
      .groupBy(sql`1`),
  ]);
  return {
    open: new Map(openRows.map((r) => [r.key, { amount: Number(r.amount), n: r.n }])),
    status: Object.fromEntries(statusRows.map((r) => [r.status || 'unpaid', r.n])) as Record<string, number>,
    billed: new Map(billedRows.map((r) => [r.day, Number(r.amount)])),
    collected: new Map(collectedRows.map((r) => [r.day, Number(r.amount)])),
  };
}

/** The public API's invoices: newest id first, items included. */
export async function apiInvoices(
  tenantId: string,
  q: { beforeId?: string; status?: InvoiceStatus; patientId?: string; updatedSince?: Date; limit: number },
  db: DbOrTx = getDb()
): Promise<InvoiceDoc[]> {
  const where = and(
    eq(invoices.tenantId, tenantId),
    q.beforeId ? lt(invoices.id, lower(q.beforeId)) : undefined,
    q.status ? eq(invoices.status, q.status) : undefined,
    q.patientId ? eq(invoices.patientId, lower(q.patientId)) : undefined,
    q.updatedSince ? gte(invoices.updatedAt, q.updatedSince) : undefined
  );
  const rows = await db.select().from(invoices).where(where).orderBy(desc(invoices.id)).limit(q.limit);
  return invoiceDocs(rows, db);
}

/** Per doctor login (visit provider): what their visits' invoices billed, collected and still owe. */
export async function invoiceTotalsByProvider(
  tenantId: string,
  providerIds: string[],
  window: { start?: Date | null; end?: Date | null },
  db: DbOrTx = getDb()
): Promise<Map<string, { paid: number; billed: number; outstanding: number }>> {
  const actors = hexIds(providerIds);
  if (!actors.length) return new Map();
  const conds: (SQL | undefined)[] = [eq(invoices.tenantId, tenantId), eq(visits.tenantId, tenantId), inArray(visits.providerId, actors)];
  if (window.start) conds.push(gte(invoices.createdAt, window.start), gte(visits.date, window.start));
  if (window.end) conds.push(lte(invoices.createdAt, window.end), lte(visits.date, window.end));
  const rows = await db
    .select({
      provider: visits.providerId,
      paid: sql<string>`coalesce(sum(${invoices.totalPaid}), 0)`,
      billed: sql<string>`coalesce(sum(${invoices.total}), 0)`,
      outstanding: sql<string>`coalesce(sum(${invoices.outstandingBalance}), 0)`,
    })
    .from(invoices)
    .innerJoin(visits, eq(visits.id, invoices.visitId))
    .where(and(...conds))
    .groupBy(visits.providerId);
  return new Map(rows.map((r) => [r.provider!, { paid: Number(r.paid), billed: Number(r.billed), outstanding: Number(r.outstanding) }]));
}

// â”€â”€ Payment reminders â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** Open invoices with a balance billed in [from, to], oldest first, with the reminders already sent. */
export async function invoicesForReminders(
  tenantId: string,
  range: { from: Date; to: Date; noneSentYet?: boolean },
  limit: number,
  db: DbOrTx = getDb()
) {
  return db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      outstandingBalance: invoices.outstandingBalance,
      createdAt: invoices.createdAt,
      patientId: invoices.patientId,
      paymentRemindersSent: invoices.paymentRemindersSent,
      firstName: patients.firstName,
      lastName: patients.lastName,
    })
    .from(invoices)
    .leftJoin(patients, eq(patients.id, invoices.patientId))
    .where(
      and(
        eq(invoices.tenantId, tenantId),
        inArray(invoices.status, OPEN_INVOICE_STATUSES),
        gt(invoices.outstandingBalance, 0),
        gte(invoices.createdAt, range.from),
        lte(invoices.createdAt, range.to),
        range.noneSentYet ? sql`coalesce(jsonb_array_length(${invoices.paymentRemindersSent}), 0) = 0` : undefined
      )
    )
    .orderBy(asc(invoices.createdAt), asc(invoices.id))
    .limit(limit);
}

/** Note that the reminder at `level` went out. */
export async function markReminderSent(tenantId: string, id: string, level: number, db: DbOrTx = getDb()): Promise<void> {
  const entry = JSON.stringify([{ level, sentAt: new Date().toISOString() }]);
  await db
    .update(invoices)
    .set({ paymentRemindersSent: sql`coalesce(${invoices.paymentRemindersSent}, '[]'::jsonb) || ${entry}::jsonb` })
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, lower(id))));
}

// â”€â”€ Writing â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** The next invoice number for a clinic: one counter for every prefix, seeded from the highest number in use. */
export async function nextInvoiceNumber(tenantId: string, prefix: string, db: DbOrTx = getDb()): Promise<string> {
  const seq = await nextSequence(
    tenantId,
    'invoice',
    async () => {
      const [row] = await db
        .select({ max: sql<string | null>`max((substring(${invoices.invoiceNumber} from '([0-9]+)\\s*$'))::bigint)` })
        .from(invoices)
        .where(and(eq(invoices.tenantId, tenantId), isNotNull(invoices.invoiceNumber)));
      return Number(row?.max ?? 0);
    },
    db
  );
  return formatCode(prefix, seq);
}

type DateIn = Date | string | null | undefined;
const toDate = (v: DateIn) => (v === null || v === undefined || v === '' ? null : v instanceof Date ? v : new Date(v));
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const ref = (v: unknown) => {
  const id = v === null || v === undefined ? '' : lower(String(v));
  return isHexId(id) ? id : null;
};

export type InvoiceItemInput = {
  serviceId?: unknown;
  code?: string;
  description?: string;
  category?: string;
  quantity: number;
  unitPrice: number;
  total: number;
  vatClass?: ItemRow['vatClass'];
};
export type InvoiceDiscountInput = {
  type: DiscountRow['type'];
  reason?: string;
  idNumber?: string;
  percentage?: number;
  amount?: number;
  appliedBy?: unknown;
};
export type InvoiceInsuranceInput = {
  provider?: string;
  policyNumber?: string;
  memberId?: string;
  coverageType?: InvoiceRow['insuranceCoverageType'];
  coverageAmount?: number;
  claimNumber?: string;
  status?: InvoiceRow['insuranceStatus'];
  notes?: string;
  hmo?: unknown;
  loaNumber?: string;
  loaDate?: DateIn;
  batch?: unknown;
  submittedAt?: DateIn;
  paidAmount?: number;
  withheldAmount?: number;
  denialReason?: string;
};
export type InvoicePhilhealthInput = {
  pin: string;
  relationship?: InvoiceRow['philhealthRelationship'];
  memberName?: string;
  caseRate?: unknown;
  caseRateCode: string;
  caseRateDescription?: string;
  hciAmount?: number;
  pfAmount?: number;
  amount?: number;
  servedOn: DateIn;
  status?: InvoiceRow['philhealthStatus'];
  claimNumber?: string;
  filedAt?: DateIn;
  paidAt?: DateIn;
  paidAmount?: number;
  withheldAmount?: number;
  note?: string;
  returnedAt?: DateIn;
  deniedAt?: DateIn;
};

/**
 * Invoice fields as the routes speak them (Mongo names). Undefined leaves a field alone; null
 * clears it. `insurance` and `philhealth` replace the whole block, as Mongo's `$set` did.
 */
export type InvoiceFields = {
  patient?: string;
  visit?: string | null;
  items?: InvoiceItemInput[];
  discounts?: InvoiceDiscountInput[];
  subtotal?: number;
  professionalFee?: number;
  professionalFeeDoctor?: string | null;
  professionalFeeType?: InvoiceRow['professionalFeeType'];
  professionalFeeNotes?: string | null;
  tax?: number;
  total?: number;
  taxBreakdown?: InvoiceTaxBreakdown | null;
  billedTo?: InvoiceBilledTo | null;
  insurance?: InvoiceInsuranceInput | null;
  philhealth?: InvoicePhilhealthInput | null;
  totalPaid?: number;
  outstandingBalance?: number;
  status?: InvoiceStatus;
  createdBy?: unknown;
};

export function insuranceColumns(i: InvoiceInsuranceInput | null) {
  return {
    insuranceProvider: str(i?.provider),
    insurancePolicyNumber: str(i?.policyNumber),
    insuranceMemberId: str(i?.memberId),
    insuranceCoverageType: i?.coverageType ?? null,
    insuranceCoverageAmount: num(i?.coverageAmount),
    insuranceClaimNumber: str(i?.claimNumber),
    insuranceStatus: i?.status ?? null,
    insuranceNotes: str(i?.notes),
    insuranceHmoId: ref(i?.hmo),
    insuranceLoaNumber: str(i?.loaNumber),
    insuranceLoaDate: toDate(i?.loaDate),
    insuranceBatchId: ref(i?.batch),
    insuranceSubmittedAt: toDate(i?.submittedAt),
    insurancePaidAmount: num(i?.paidAmount),
    insuranceWithheldAmount: num(i?.withheldAmount),
    insuranceDenialReason: str(i?.denialReason),
  };
}

/** The PhilHealth block as columns; a block gets the subdocument's defaults (member, draft, zero amounts). */
export function philhealthColumns(p: InvoicePhilhealthInput | null) {
  return {
    philhealthPin: str(p?.pin),
    philhealthRelationship: p ? (p.relationship ?? 'member') : null,
    philhealthMemberName: str(p?.memberName),
    philhealthCaseRateId: ref(p?.caseRate),
    philhealthCaseRateCode: str(p?.caseRateCode),
    philhealthCaseRateDescription: str(p?.caseRateDescription),
    philhealthHciAmount: p ? (num(p.hciAmount) ?? 0) : null,
    philhealthPfAmount: p ? (num(p.pfAmount) ?? 0) : null,
    philhealthAmount: p ? (num(p.amount) ?? 0) : null,
    philhealthServedOn: toDate(p?.servedOn),
    philhealthStatus: p ? (p.status ?? 'draft') : null,
    philhealthClaimNumber: str(p?.claimNumber),
    philhealthFiledAt: toDate(p?.filedAt),
    philhealthPaidAt: toDate(p?.paidAt),
    philhealthPaidAmount: num(p?.paidAmount),
    philhealthWithheldAmount: num(p?.withheldAmount),
    philhealthNote: str(p?.note),
    philhealthReturnedAt: toDate(p?.returnedAt),
    philhealthDeniedAt: toDate(p?.deniedAt),
  };
}

/** Invoice columns to set directly (a partial claim block, a status). */
export type InvoiceColumns = Partial<typeof invoices.$inferInsert>;
type InvoiceSet = InvoiceColumns;

function columnsOf(f: InvoiceFields): InvoiceSet {
  const set: InvoiceSet = {};
  if (f.patient !== undefined) set.patientId = ref(f.patient);
  if (f.visit !== undefined) set.visitId = ref(f.visit);
  if (f.subtotal !== undefined) set.subtotal = num(f.subtotal);
  if (f.professionalFee !== undefined) set.professionalFee = num(f.professionalFee);
  if (f.professionalFeeDoctor !== undefined) set.professionalFeeDoctorId = ref(f.professionalFeeDoctor);
  if (f.professionalFeeType !== undefined) set.professionalFeeType = f.professionalFeeType ?? null;
  if (f.professionalFeeNotes !== undefined) set.professionalFeeNotes = str(f.professionalFeeNotes);
  if (f.tax !== undefined) set.tax = num(f.tax);
  if (f.total !== undefined) set.total = num(f.total);
  if (f.taxBreakdown !== undefined) set.taxBreakdown = f.taxBreakdown ?? null;
  if (f.billedTo !== undefined) set.billedTo = f.billedTo ?? null;
  if (f.insurance !== undefined) Object.assign(set, insuranceColumns(f.insurance));
  if (f.philhealth !== undefined) Object.assign(set, philhealthColumns(f.philhealth));
  if (f.totalPaid !== undefined) set.totalPaid = num(f.totalPaid);
  if (f.outstandingBalance !== undefined) set.outstandingBalance = num(f.outstandingBalance);
  if (f.status !== undefined) set.status = f.status;
  if (f.createdBy !== undefined) set.createdById = ref(f.createdBy);
  return set;
}

/** This clinic's services among these ids (an item's link to a service it doesn't have is dropped). */
async function knownServices(tenantId: string, ids: unknown[], db: DbOrTx): Promise<Set<string>> {
  const valid = hexIds(ids);
  if (!valid.length) return new Set();
  const rows = await db.select({ id: services.id }).from(services).where(and(eq(services.tenantId, tenantId), inArray(services.id, valid)));
  return new Set(rows.map((r) => r.id));
}

async function writeChildren(tx: DbOrTx, tenantId: string, invoiceId: string, f: InvoiceFields, replace: boolean) {
  if (f.items !== undefined) {
    if (replace) await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, invoiceId));
    const known = await knownServices(tenantId, f.items.map((i) => i.serviceId), tx);
    if (f.items.length) {
      await tx.insert(invoiceItems).values(
        f.items.map((i, position) => {
          const serviceId = ref(i.serviceId);
          return {
            id: newId(),
            invoiceId,
            position,
            serviceId: serviceId && known.has(serviceId) ? serviceId : null,
            code: str(i.code),
            description: str(i.description),
            category: str(i.category),
            quantity: Number(i.quantity) || 1,
            unitPrice: Number(i.unitPrice) || 0,
            total: Number(i.total) || 0,
            vatClass: i.vatClass ?? null,
          };
        })
      );
    }
  }
  if (f.discounts !== undefined) {
    if (replace) await tx.delete(invoiceDiscounts).where(eq(invoiceDiscounts.invoiceId, invoiceId));
    if (f.discounts.length) {
      await tx.insert(invoiceDiscounts).values(
        f.discounts.map((d, position) => ({
          id: newId(),
          invoiceId,
          position,
          type: d.type,
          reason: str(d.reason),
          idNumber: str(d.idNumber),
          percentage: num(d.percentage),
          amount: num(d.amount),
          appliedById: ref(d.appliedBy),
        }))
      );
    }
  }
}

/** Create one of this clinic's invoices with the next number. Items' unknown service links are dropped. */
export async function createInvoice(tenantId: string, prefix: string, f: InvoiceFields & { patient: string }, db: DbOrTx = getDb()): Promise<InvoiceRow> {
  return (await createInvoiceIf(tenantId, prefix, f, {}, db))!;
}

/**
 * The visit's bill, made only when the visit has none yet: the check and the insert hold a lock
 * on the visit, so two closes at once can't bill it twice. Null when it already had one.
 */
export async function createVisitInvoiceOnce(tenantId: string, prefix: string, f: InvoiceFields & { patient: string; visit: string }, db: DbOrTx = getDb()) {
  return createInvoiceIf(tenantId, prefix, f, { onlyUnbilledVisit: true }, db);
}

async function createInvoiceIf(
  tenantId: string,
  prefix: string,
  f: InvoiceFields & { patient: string },
  opts: { onlyUnbilledVisit?: boolean },
  db: DbOrTx
): Promise<InvoiceRow | null> {
  return db.transaction(async (tx) => {
    if (opts.onlyUnbilledVisit && f.visit) {
      const visitId = lower(String(f.visit));
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'invoice-for-visit:' + visitId}))`);
      const [existing] = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(and(eq(invoices.tenantId, tenantId), eq(invoices.visitId, visitId)))
        .limit(1);
      if (existing) return null;
    }
    const invoiceNumber = await nextInvoiceNumber(tenantId, prefix, tx);
    const [row] = await tx
      .insert(invoices)
      .values({ ...columnsOf(f), id: newId(), tenantId, invoiceNumber })
      .returning();
    await writeChildren(tx, tenantId, row.id, f, false);
    return row;
  });
}

/**
 * Change one of this clinic's invoices. With `unchangedSince`, only when nobody wrote to it since
 * (a payment, another edit). Null when it isn't this clinic's or it changed.
 */
export async function updateInvoice(
  tenantId: string,
  id: string,
  f: InvoiceFields,
  opts: { unchangedSince?: Date } = {},
  db: DbOrTx = getDb()
): Promise<InvoiceRow | null> {
  if (!isHexId(lower(String(id)))) return null;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(invoices)
      .set({ ...columnsOf(f), updatedAt: new Date() })
      .where(
        and(
          eq(invoices.tenantId, tenantId),
          eq(invoices.id, lower(String(id))),
          opts.unchangedSince ? sql`date_trunc('milliseconds', ${invoices.updatedAt}) = ${opts.unchangedSince.toISOString()}::timestamptz` : undefined
        )
      )
      .returning();
    if (!row) return null;
    await writeChildren(tx, tenantId, row.id, f, true);
    return row;
  });
}

export type NewPaymentRow = {
  method: PaymentRow['method'];
  amount: number;
  date?: Date;
  receiptNo?: string;
  referenceNo?: string;
  notes?: string;
  processedBy?: unknown;
  accountId?: unknown;
};

export type AddPaymentsResult =
  | { ok: true; before: InvoiceStatus; row: InvoiceRow }
  /** `alreadyRecorded`: the invoice already has a payment into that account with that reference. */
  | { ok: false; status: number; error: string; alreadyRecorded?: true };

/**
 * Add payments to one of this clinic's invoices and recompute its totals and status, holding the
 * invoice row so concurrent payments can never overpay it, nor record one account's payment
 * reference twice. With `expect`, only while the PhilHealth claim is still in that status. All
 * land, or none.
 */
export async function addInvoicePayments(
  tenantId: string,
  invoiceId: string,
  payments: NewPaymentRow[],
  alsoSet: InvoiceColumns = {},
  db: DbOrTx = getDb(),
  expect: { philhealthStatus?: InvoiceRow['philhealthStatus'] } = {}
): Promise<AddPaymentsResult> {
  if (!isHexId(lower(String(invoiceId)))) return { ok: false, status: 404, error: 'Invoice not found' };
  const id = lower(String(invoiceId));
  const amount = round2(payments.reduce((s, p) => s + p.amount, 0));
  const referenced = payments.flatMap((p) => {
    const accountId = ref(p.accountId);
    const referenceNo = str(p.referenceNo);
    return accountId && referenceNo ? [and(eq(invoicePayments.accountId, accountId), eq(invoicePayments.referenceNo, referenceNo))] : [];
  });
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: invoices.id, total: invoices.total, status: invoices.status, philhealthStatus: invoices.philhealthStatus })
      .from(invoices)
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, id)))
      .for('update');
    if (!current) return { ok: false as const, status: 404, error: 'Invoice not found' };
    if (referenced.length) {
      const [recorded] = await tx
        .select({ id: invoicePayments.id })
        .from(invoicePayments)
        .where(and(eq(invoicePayments.invoiceId, id), or(...referenced)))
        .limit(1);
      if (recorded) return { ok: false as const, status: 409, error: 'This payment is already recorded on the invoice', alreadyRecorded: true as const };
    }
    if (current.status === 'refunded') return { ok: false as const, status: 409, error: 'Cannot record a payment on a refunded invoice' };
    if (expect.philhealthStatus && current.philhealthStatus !== expect.philhealthStatus) {
      return { ok: false as const, status: 409, error: 'This claim changed while you were saving. Reload and try again.' };
    }
    const [paid] = await tx
      .select({ sum: sql<string>`coalesce(sum(${invoicePayments.amount}), 0)`, next: sql<number>`coalesce(max(${invoicePayments.position}) + 1, 0)`.mapWith(Number) })
      .from(invoicePayments)
      .where(eq(invoicePayments.invoiceId, id));
    const outstanding = round2((current.total ?? 0) - Number(paid?.sum ?? 0));
    if (amount > outstanding + PAYMENT_EPSILON) {
      return { ok: false as const, status: 400, error: `Payment exceeds the outstanding balance (${outstanding.toFixed(2)})` };
    }
    await tx.insert(invoicePayments).values(
      payments.map((p, i) => ({
        id: newId(),
        invoiceId: id,
        position: (paid?.next ?? 0) + i,
        method: p.method,
        amount: p.amount,
        date: p.date ?? new Date(),
        receiptNo: str(p.receiptNo),
        referenceNo: str(p.referenceNo),
        processedById: ref(p.processedBy),
        notes: str(p.notes),
        accountId: ref(p.accountId),
      }))
    );
    const row = await settleTotals(tx, id, alsoSet);
    return { ok: true as const, before: current.status, row };
  });
}

/**
 * Recompute totalPaid, outstandingBalance and status from the invoice's payments (a refunded
 * invoice keeps its status), with any extra columns in the same write.
 */
export async function settleTotals(tx: DbOrTx, invoiceId: string, extra: InvoiceSet = {}): Promise<InvoiceRow> {
  const paidSum = sql`(select round(coalesce(sum(p.amount), 0), 2) from ${invoicePayments} p where p.invoice_id = ${invoiceId})`;
  const [row] = await tx
    .update(invoices)
    .set({
      ...extra,
      totalPaid: sql`${paidSum}`,
      outstandingBalance: sql`round(coalesce(${invoices.total}, 0) - ${paidSum}, 2)`,
      status: sql`case when ${invoices.status} = 'refunded' then 'refunded'
        when round(coalesce(${invoices.total}, 0) - ${paidSum}, 2) <= 0 then 'paid'
        when ${paidSum} > 0 then 'partial' else 'unpaid' end`,
      updatedAt: new Date(),
    })
    .where(eq(invoices.id, invoiceId))
    .returning();
  return row;
}

/**
 * Set columns on one of this clinic's invoices, optionally only while `when` holds (e.g. the
 * claim is still in the status the caller read). The updated row, or null when nothing matched.
 */
export async function setInvoiceColumns(
  tenantId: string,
  id: string,
  columns: InvoiceColumns,
  when?: SQL,
  db: DbOrTx = getDb()
): Promise<InvoiceRow | null> {
  if (!isHexId(lower(String(id)))) return null;
  const [row] = await db
    .update(invoices)
    .set({ ...columns, updatedAt: new Date() })
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, lower(String(id))), when))
    .returning();
  return row ?? null;
}

// â”€â”€ Online pay (pay links, "I've paid" claims, provider notices) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** Checkouts kept per invoice (Mongo's `$slice: -50`). */
const PAY_LINKS_KEPT = 50;
/** Unconfirmed "I've paid" claims a patient may have open on one invoice. */
export const MAX_PENDING_CLAIMS = 3;

export type PayInvoice = {
  _id: string;
  invoiceNumber: string;
  status: InvoiceStatus;
  total: number | null;
  outstandingBalance: number | null;
  professionalFeeDoctor: string | null;
  patient: { _id: string; firstName: string; lastName: string; phone: string | null; email: string | null } | null;
  pendingClaims: number;
};

/** What the pay link, pay page and checkout need of an invoice; the patient only if linked to this clinic. */
export async function getPayInvoice(tenantId: string, invoiceId: string, db: DbOrTx = getDb()): Promise<PayInvoice | null> {
  if (!isHexId(lower(String(invoiceId)))) return null;
  const [row] = await db
    .select({
      _id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      total: invoices.total,
      outstandingBalance: invoices.outstandingBalance,
      professionalFeeDoctor: invoices.professionalFeeDoctorId,
      patientId: invoices.patientId,
      pendingClaims: sql<number>`(select count(*) from ${invoicePaymentClaims} c where c.invoice_id = ${sql.raw('"invoices"."id"')} and c.status = 'pending')`.mapWith(Number),
    })
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, lower(String(invoiceId)))))
    .limit(1);
  if (!row) return null;
  const [patient] = row.patientId
    ? await db
        .select({ _id: patients.id, firstName: patients.firstName, lastName: patients.lastName, phone: patients.phone, email: patients.email })
        .from(patients)
        .where(patientInTenant(tenantId, eq(patients.id, row.patientId)))
        .limit(1)
    : [];
  const { patientId: _p, ...rest } = row;
  void _p;
  return { ...rest, invoiceNumber: rest.invoiceNumber ?? '', patient: patient ?? null };
}

/** Note a checkout this invoice started (only its own checkouts' notices are applied), keeping the latest 50. */
export async function addPayLink(
  tenantId: string,
  invoiceId: string,
  link: { checkoutId: string; accountId: string; provider: string; amount: number },
  db: DbOrTx = getDb()
): Promise<boolean> {
  const id = lower(String(invoiceId));
  if (!isHexId(id)) return false;
  return db.transaction(async (tx) => {
    const [held] = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, id)))
      .for('update');
    if (!held) return false;
    await tx.insert(invoicePayLinks).values({ id: newId(), invoiceId: id, checkoutId: link.checkoutId, accountId: lower(link.accountId), provider: link.provider, amount: link.amount, createdAt: new Date() });
    const keep = tx
      .select({ id: invoicePayLinks.id })
      .from(invoicePayLinks)
      .where(eq(invoicePayLinks.invoiceId, id))
      .orderBy(desc(invoicePayLinks.createdAt), desc(invoicePayLinks.id))
      .limit(PAY_LINKS_KEPT);
    await tx.delete(invoicePayLinks).where(and(eq(invoicePayLinks.invoiceId, id), sql`${invoicePayLinks.id} not in (${keep})`));
    return true;
  });
}

export type NewPaymentClaim = {
  accountId: string;
  method: ClaimRow['method'];
  amount: number;
  referenceNo: string;
  payerName?: string;
  note?: string;
};

/**
 * A patient's "I've paid" for staff to confirm. Refused when the invoice is gone or refunded, or
 * already has MAX_PENDING_CLAIMS waiting (checked with the invoice held, so two at once can't
 * both slip in).
 */
export async function addPaymentClaim(
  tenantId: string,
  invoiceId: string,
  claim: NewPaymentClaim,
  db: DbOrTx = getDb()
): Promise<'added' | 'not-found' | 'too-many'> {
  const id = lower(String(invoiceId));
  if (!isHexId(id)) return 'not-found';
  return db.transaction(async (tx) => {
    const [held] = await tx
      .select({ id: invoices.id, status: invoices.status })
      .from(invoices)
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, id)))
      .for('update');
    if (!held || held.status === 'refunded') return 'not-found' as const;
    const [pending] = await tx
      .select({ n: count() })
      .from(invoicePaymentClaims)
      .where(and(eq(invoicePaymentClaims.invoiceId, id), eq(invoicePaymentClaims.status, 'pending')));
    if ((pending?.n ?? 0) >= MAX_PENDING_CLAIMS) return 'too-many' as const;
    await tx.insert(invoicePaymentClaims).values({
      id: newId(),
      invoiceId: id,
      accountId: ref(claim.accountId),
      method: claim.method,
      amount: claim.amount,
      referenceNo: claim.referenceNo,
      payerName: str(claim.payerName),
      note: str(claim.note),
      status: 'pending',
      submittedAt: new Date(),
    });
    return 'added' as const;
  });
}

export type DecideClaimResult =
  | { ok: true; paid?: { before: InvoiceStatus; row: InvoiceRow } }
  | { ok: false; status: number; error: string };

/**
 * Staff confirm or reject a pending claim, in one transaction: the claim row is held (a double
 * click finds it decided), and a confirmed claim's payment is recorded with it, or nothing is.
 */
export async function decidePaymentClaim(
  opts: { tenantId: string; invoiceId: string; claimId: string; action: 'confirm' | 'reject'; reason?: string; userId: string },
  db: DbOrTx = getDb()
): Promise<DecideClaimResult> {
  const invoiceId = lower(String(opts.invoiceId));
  const claimId = lower(String(opts.claimId));
  if (!isHexId(invoiceId) || !isHexId(claimId)) return { ok: false, status: 409, error: 'This claim was already handled.' };
  return db.transaction(async (tx) => {
    const [claim] = await tx
      .select({ c: invoicePaymentClaims })
      .from(invoicePaymentClaims)
      .innerJoin(invoices, eq(invoices.id, invoicePaymentClaims.invoiceId))
      .where(
        and(
          eq(invoicePaymentClaims.id, claimId),
          eq(invoicePaymentClaims.invoiceId, invoiceId),
          eq(invoices.tenantId, opts.tenantId),
          eq(invoicePaymentClaims.status, 'pending')
        )
      )
      .for('update', { of: invoicePaymentClaims });
    if (!claim) return { ok: false as const, status: 409, error: 'This claim was already handled.' };
    let paid: { before: InvoiceStatus; row: InvoiceRow } | undefined;
    if (opts.action === 'confirm') {
      const c = claim.c;
      const r = await addInvoicePayments(
        opts.tenantId,
        invoiceId,
        [
          {
            method: c.method,
            amount: c.amount,
            referenceNo: c.referenceNo,
            processedBy: opts.userId,
            accountId: c.accountId,
            notes: `Confirmed from the patient's pay page${c.payerName ? ` (paid by ${c.payerName})` : ''}`,
          },
        ],
        {},
        tx
      );
      // The claim stays pending, so staff see why and can decide again.
      if (!r.ok) return r;
      paid = { before: r.before, row: r.row };
    }
    await tx
      .update(invoicePaymentClaims)
      .set({ status: opts.action === 'confirm' ? 'confirmed' : 'rejected', decidedAt: new Date(), decidedById: ref(opts.userId), ...(opts.reason ? { reason: opts.reason } : {}) })
      .where(eq(invoicePaymentClaims.id, claimId));
    return { ok: true as const, paid };
  });
}

/** The invoice that started `checkoutId` with this account, if any. */
export async function invoiceForCheckout(tenantId: string, checkoutId: string, accountId: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({ _id: invoices.id, invoiceNumber: invoices.invoiceNumber })
    .from(invoicePayLinks)
    .innerJoin(invoices, eq(invoices.id, invoicePayLinks.invoiceId))
    .where(and(eq(invoicePayLinks.checkoutId, checkoutId), eq(invoicePayLinks.accountId, lower(accountId)), eq(invoices.tenantId, tenantId)))
    .limit(1);
  return row ?? null;
}

/** Has this invoice already recorded a payment with this reference? */
export async function paymentReferenceExists(tenantId: string, invoiceId: string, referenceNo: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(lower(String(invoiceId)))) return false;
  const [row] = await db
    .select({ id: invoicePayments.id })
    .from(invoicePayments)
    .innerJoin(invoices, eq(invoices.id, invoicePayments.invoiceId))
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, lower(String(invoiceId))), eq(invoicePayments.referenceNo, referenceNo)))
    .limit(1);
  return !!row;
}

/** A provider reported a refund of a payment into this account: mark it on the clinic's invoice. */
export async function markPaymentRefunded(
  tenantId: string,
  accountId: string,
  referenceNo: string,
  refundedAmount: number | 'full',
  db: DbOrTx = getDb()
): Promise<boolean> {
  const rows = await db
    .update(invoicePayments)
    .set({ refundedAt: new Date(), ...(refundedAmount === 'full' ? {} : { refundedAmount }) })
    .where(
      and(
        eq(invoicePayments.referenceNo, referenceNo),
        eq(invoicePayments.accountId, lower(accountId)),
        sql`${invoicePayments.invoiceId} in (select i.id from ${invoices} i where i.tenant_id = ${tenantId})`
      )
    )
    .returning({ id: invoicePayments.id });
  return rows.length > 0;
}

// â”€â”€ Service usage (the services page) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/**
 * How the clinic's invoice lines since `since` were charged (refunded invoices left out): per
 * linked service; hand-typed lines by their trimmed, lower-cased description; the automatic
 * invoice's fixed consultation fee (code CONSULT, no service); and all lines.
 */
export async function serviceUsage(tenantId: string, since: Date, db: DbOrTx = getDb()) {
  const inWindow = and(eq(invoices.tenantId, tenantId), ne(invoices.status, 'refunded'), gte(invoices.createdAt, since));
  const trimmed = sql<string>`btrim(${invoiceItems.description}, ' ' || chr(9) || chr(10) || chr(13))`;
  const [linked, typed, counts] = await Promise.all([
    db
      .select({
        _id: invoiceItems.serviceId,
        lines: count(),
        quantity: sql<string>`sum(coalesce(${invoiceItems.quantity}, 1))`.mapWith(Number),
        amount: sql<string>`sum(coalesce(${invoiceItems.total}, 0))`.mapWith(Number),
        last: sql<Date>`max(${invoices.createdAt})`.mapWith((v) => new Date(v)),
      })
      .from(invoiceItems)
      .innerJoin(invoices, eq(invoices.id, invoiceItems.invoiceId))
      .where(and(inWindow, isNotNull(invoiceItems.serviceId)))
      .groupBy(invoiceItems.serviceId),
    db
      .select({
        _id: sql<string>`lower(${trimmed})`,
        label: sql<string>`(array_agg(${trimmed} order by ${invoices.createdAt}, ${invoiceItems.position}))[1]`,
        lines: count(),
        prices: sql<(number | null)[]>`json_agg(${invoiceItems.unitPrice})`,
      })
      .from(invoiceItems)
      .innerJoin(invoices, eq(invoices.id, invoiceItems.invoiceId))
      .where(
        and(
          inWindow,
          sql`${invoiceItems.serviceId} is null`,
          sql`${invoiceItems.code} is distinct from 'CONSULT'`,
          sql`coalesce(${invoiceItems.description}, '') <> ''`
        )
      )
      .groupBy(sql`1`)
      .orderBy(sql`count(*) desc`, sql`1`),
    db
      .select({
        total: count(),
        fallback: sql<number>`count(*) filter (where ${invoiceItems.serviceId} is null and ${invoiceItems.code} = 'CONSULT' and ${invoiceItems.category} = 'consultation')`.mapWith(Number),
      })
      .from(invoiceItems)
      .innerJoin(invoices, eq(invoices.id, invoiceItems.invoiceId))
      .where(inWindow),
  ]);
  return {
    linked: linked.map((l) => ({ ...l, _id: String(l._id) })),
    typed: typed.map((t) => ({ ...t, prices: (t.prices ?? []).map((p) => (p === null ? null : Number(p))) })),
    fallback: [{ n: counts[0]?.fallback ?? 0 }],
    total: [{ n: counts[0]?.total ?? 0 }],
  };
}
