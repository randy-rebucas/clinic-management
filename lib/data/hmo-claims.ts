import 'server-only';

import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, lte, gt, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { nextSequence, formatCode } from '@/lib/db/counters';
import { patientInTenant } from '@/lib/db/scope';
import { likeText } from '@/lib/db/search';
import { pgError } from '@/lib/db/errors';
import { hmoClaimBatchClaims, hmoClaimBatchRemittances, hmoClaimBatches, hmos, invoices, patients, users } from '@/lib/db/schema';
import { roundMoney } from '@/lib/invoice-totals';
import {
  OWED_AGING,
  WAITING_STATUSES,
  claimProblem,
  dueDate,
  owedAgingOf,
  suggestedWithholding,
  type BatchRow,
  type BatchShow,
  type DraftRef,
  type HmoInsights,
  type OpenClaim,
  type OwedAgingKey,
} from '@/lib/hmo';
import { addInvoicePayments, invoiceDocs, PAYMENT_EPSILON, type InvoiceRow } from '@/lib/data/invoices';
import { announceInvoicePaid } from '@/lib/invoice-payments';

/**
 * HMO claims and transmittals (Postgres). Replaces lib/hmo-claims.ts on models/HmoClaimBatch and
 * the claim fields of models/Invoice.
 *
 * Each step that touches a transmittal and its bills runs in one transaction: a bill is claimed by
 * locking its row, so no claim-then-undo is needed, and posting a payment or closing a
 * transmittal holds the transmittal's row (`FOR UPDATE NOWAIT`: a second one at the same moment
 * is told to wait and reload, as the Mongo `postingSince` lease did).
 */

export type { OpenClaim };

type Fail = { ok: false; status: number; error: string };
type HmoRow = typeof hmos.$inferSelect;
type BatchRowDb = typeof hmoClaimBatches.$inferSelect;
type ClaimLineRow = typeof hmoClaimBatchClaims.$inferSelect;
type Rates = { withholdingServicesRate: number; withholdingProfessionalRate: number };

const DAY = 86_400_000;
const lower = (id: string) => String(id).toLowerCase();
const hexIds = (ids: unknown[]) => [...new Set(ids.map((id) => lower(String(id ?? ''))).filter(isHexId))];

function compact(values: Record<string, unknown>): Record<string, any> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

/** What the payer is asked for: the covered amount (when one was entered) but never more than is still owed. */
function claimAmount(inv: Pick<InvoiceRow, 'outstandingBalance' | 'total' | 'insuranceCoverageAmount'>): number {
  const owed = Math.max(0, roundMoney(Number(inv.outstandingBalance ?? inv.total) || 0));
  const covered = Number(inv.insuranceCoverageAmount) || 0;
  return roundMoney(covered > 0 ? Math.min(covered, owed) : owed);
}

/** Bills with a payer claim not yet sent in a transmittal, nor paid or refused. */
const openClaim = (tenantId: string): SQL =>
  and(
    eq(invoices.tenantId, tenantId),
    notInArray(invoices.status, ['refunded', 'paid']),
    isNotNull(invoices.insuranceProvider),
    ne(invoices.insuranceProvider, ''),
    isNull(invoices.insuranceBatchId),
    or(isNull(invoices.insuranceStatus), notInArray(invoices.insuranceStatus, ['paid', 'rejected']))
  )!;

/** The patient's name when the patient is this clinic's ('' otherwise). */
const patientNameCol = sql<string | null>`nullif(trim(coalesce(${patients.firstName}, '') || ' ' || coalesce(${patients.lastName}, '')), '')`;
const clinicPatientJoin = (tenantId: string) => patientInTenant(tenantId, eq(patients.id, invoices.patientId));

/** At most this many claims to send are listed; the insights count all of them. */
export const OPEN_CLAIMS_LIMIT = 1000;

/** Claims billed to a payer and not yet sent in a transmittal, oldest first. */
export async function listOpenClaims(tenantId: string, db: DbOrTx = getDb()): Promise<OpenClaim[]> {
  const [rows, payers] = await Promise.all([
    db
      .select({ inv: invoices, patientName: patientNameCol, patientId: patients.id })
      .from(invoices)
      .leftJoin(patients, clinicPatientJoin(tenantId))
      .where(openClaim(tenantId))
      .orderBy(asc(invoices.createdAt), asc(invoices.id))
      .limit(OPEN_CLAIMS_LIMIT),
    db.select({ id: hmos.id, requiresLoa: hmos.requiresLoa }).from(hmos).where(eq(hmos.tenantId, tenantId)),
  ]);
  const byId = new Map(payers.map((h) => [h.id, h]));
  return rows.map(({ inv, patientName, patientId }) => {
    // A payer id that no longer matches the directory is treated as not on the list.
    const hmo = inv.insuranceHmoId ? (byId.get(inv.insuranceHmoId) ?? null) : null;
    const hmoId = hmo ? hmo.id : null;
    const amount = claimAmount(inv);
    return {
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber ?? '',
      createdAt: inv.createdAt.toISOString(),
      patientName: patientId ? (patientName ?? '') : 'Patient record unavailable',
      provider: inv.insuranceProvider ?? '',
      hmoId,
      memberId: inv.insuranceMemberId ?? '',
      loaNumber: inv.insuranceLoaNumber ?? '',
      amount,
      problem: hmoId ? claimProblem({ loaNumber: inv.insuranceLoaNumber, amount }, hmo) : 'Its payer isn’t on the HMO list yet.',
    };
  });
}

/** Drafts not yet sent, one per payer at most in practice: claims can be added to them. */
export async function listDrafts(tenantId: string, db: DbOrTx = getDb()): Promise<DraftRef[]> {
  const rows = await db
    .select({
      id: hmoClaimBatches.id,
      hmoId: hmoClaimBatches.hmoId,
      batchNumber: hmoClaimBatches.batchNumber,
      claims: sql<number>`(select count(*) from ${hmoClaimBatchClaims} c where c.batch_id = ${sql.raw('"hmo_claim_batches"."id"')})`.mapWith(Number),
    })
    .from(hmoClaimBatches)
    .where(and(eq(hmoClaimBatches.tenantId, tenantId), eq(hmoClaimBatches.status, 'draft')))
    .orderBy(desc(hmoClaimBatches.createdAt), desc(hmoClaimBatches.id))
    .limit(200);
  return rows.map((d) => ({ _id: d.id, hmoId: d.hmoId, batchNumber: d.batchNumber, claims: d.claims }));
}

/**
 * Claims whose payer isn't on the HMO list (typed on the invoice) are linked to a payer that is,
 * so they can be sent. Matches the typed name exactly, ignoring case and spaces at the ends.
 */
export async function linkUnlistedClaims(tenantId: string, provider: string, hmoId: string, db: DbOrTx = getDb()): Promise<{ ok: true; linked: number } | Fail> {
  if (!isHexId(lower(hmoId))) return { ok: false, status: 404, error: 'HMO not found' };
  const [hmo] = await db.select({ id: hmos.id, name: hmos.name }).from(hmos).where(and(eq(hmos.tenantId, tenantId), eq(hmos.id, lower(hmoId))));
  if (!hmo) return { ok: false, status: 404, error: 'HMO not found' };
  const known = db.select({ id: hmos.id }).from(hmos).where(eq(hmos.tenantId, tenantId));
  const linked = await db
    .update(invoices)
    .set({ insuranceHmoId: hmo.id, insuranceProvider: hmo.name, updatedAt: new Date() })
    .where(
      and(
        openClaim(tenantId),
        sql`lower(btrim(${invoices.insuranceProvider}, E' \\t\\n\\r\\f\\v')) = lower(${provider.trim()})`,
        or(isNull(invoices.insuranceHmoId), notInArray(invoices.insuranceHmoId, known))
      )
    )
    .returning({ id: invoices.id });
  return { ok: true, linked: linked.length };
}

/** The tax a payer is likely to withhold on `amount` of this bill, at the payer's rates. */
function withholdingOn(inv: Pick<InvoiceRow, 'total' | 'subtotal' | 'professionalFee' | 'taxBreakdown'>, amount: number, rates: Rates): number {
  const total = Number(inv.total) || 0;
  const gross = (Number(inv.subtotal) || 0) + (Number(inv.professionalFee) || 0);
  const vat = Number(inv.taxBreakdown?.vatAmount) || 0;
  return suggestedWithholding({
    amount,
    pfShare: gross > 0 ? (Number(inv.professionalFee) || 0) / gross : 0,
    netFactor: total > 0 && vat > 0 ? (total - vat) / total : 1,
    servicesRate: Number(rates.withholdingServicesRate) || 0,
    professionalRate: Number(rates.withholdingProfessionalRate) || 0,
  });
}

type NewLine = Omit<typeof hmoClaimBatchClaims.$inferInsert, 'id' | 'batchId' | 'position'>;

/**
 * The claim lines for bills to one payer, with the bills locked so no other transmittal can take
 * them before this transaction ends; or the first reason one can't be claimed.
 */
async function lockClaimLines(tx: DbOrTx, tenantId: string, hmo: HmoRow, ids: string[]): Promise<{ ok: true; lines: NewLine[] } | Fail> {
  const rows = await tx
    .select({ inv: invoices, patientName: patientNameCol })
    .from(invoices)
    .leftJoin(patients, clinicPatientJoin(tenantId))
    .where(and(openClaim(tenantId), inArray(invoices.id, ids), eq(invoices.insuranceHmoId, hmo.id)))
    .orderBy(asc(invoices.createdAt), asc(invoices.id))
    .for('update', { of: invoices });
  if (rows.length !== ids.length) {
    return { ok: false, status: 409, error: 'Some of those claims were already sent, paid, or billed to another HMO. Reload and choose again.' };
  }
  const lines: NewLine[] = [];
  for (const { inv, patientName } of rows) {
    const amount = claimAmount(inv);
    const problem = claimProblem({ loaNumber: inv.insuranceLoaNumber, amount }, hmo);
    if (problem) return { ok: false, status: 400, error: `${inv.invoiceNumber}: ${problem}` };
    lines.push({
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      patientName: patientName ?? '',
      memberId: inv.insuranceMemberId,
      loaNumber: inv.insuranceLoaNumber,
      amount,
      paid: 0,
      withheld: 0,
      suggestedWithheld: withholdingOn(inv, amount, hmo),
      status: 'pending',
    });
  }
  return { ok: true, lines };
}

async function setTotalClaimed(tx: DbOrTx, batchId: string) {
  await tx
    .update(hmoClaimBatches)
    .set({
      totalClaimed: sql`(select round(coalesce(sum(c.amount), 0), 2) from ${hmoClaimBatchClaims} c where c.batch_id = ${batchId})`,
      updatedAt: new Date(),
    })
    .where(eq(hmoClaimBatches.id, batchId));
}

/** Put claims to one HMO into a new draft transmittal. Each bill is claimed once. */
export async function createBatch(opts: { tenantId: string; hmoId: string; invoiceIds: string[]; userId: string }, db: DbOrTx = getDb()): Promise<{ ok: true; batchId: string } | Fail> {
  const t = opts.tenantId;
  if (!isHexId(lower(opts.hmoId))) return { ok: false, status: 404, error: 'HMO not found' };
  const ids = hexIds(opts.invoiceIds);
  return db.transaction(async (tx) => {
    const [hmo] = await tx.select().from(hmos).where(and(eq(hmos.tenantId, t), eq(hmos.id, lower(opts.hmoId))));
    if (!hmo) return { ok: false as const, status: 404, error: 'HMO not found' };
    const built = await lockClaimLines(tx, t, hmo, ids);
    if (!built.ok) return built;
    const seq = await nextSequence(t, 'hmo-batch', undefined, tx);
    const [batch] = await tx
      .insert(hmoClaimBatches)
      .values({
        id: newId(),
        tenantId: t,
        hmoId: hmo.id,
        hmoName: hmo.name,
        batchNumber: formatCode('TR', seq),
        status: 'draft',
        totalClaimed: roundMoney(built.lines.reduce((s, l) => s + Number(l.amount), 0)),
        createdById: isHexId(lower(opts.userId)) ? lower(opts.userId) : null,
      })
      .returning({ id: hmoClaimBatches.id });
    await tx.insert(hmoClaimBatchClaims).values(built.lines.map((l, position) => ({ ...l, id: newId(), batchId: batch.id, position })));
    await tx.update(invoices).set({ insuranceBatchId: batch.id, updatedAt: new Date() }).where(and(eq(invoices.tenantId, t), inArray(invoices.id, ids)));
    return { ok: true as const, batchId: batch.id };
  });
}

/** This clinic's transmittal, its row held for the rest of the transaction. */
async function lockBatch(tx: DbOrTx, tenantId: string, batchId: string, opts: { noWait?: boolean } = {}): Promise<BatchRowDb | null> {
  if (!isHexId(lower(batchId))) return null;
  const [batch] = await tx
    .select()
    .from(hmoClaimBatches)
    .where(and(eq(hmoClaimBatches.tenantId, tenantId), eq(hmoClaimBatches.id, lower(batchId))))
    .for('update', opts.noWait ? { noWait: true } : {});
  return batch ?? null;
}

async function linesOf(tx: DbOrTx, batchId: string): Promise<ClaimLineRow[]> {
  return tx.select().from(hmoClaimBatchClaims).where(eq(hmoClaimBatchClaims.batchId, batchId)).orderBy(asc(hmoClaimBatchClaims.position));
}

/** Add claims to a draft transmittal to the same payer. */
export async function addClaims(tenantId: string, batchId: string, invoiceIds: string[], db: DbOrTx = getDb()): Promise<{ ok: true; added: number } | Fail> {
  return db.transaction(async (tx) => {
    const batch = await lockBatch(tx, tenantId, batchId);
    if (!batch) return { ok: false as const, status: 404, error: 'Transmittal not found' };
    if (batch.status !== 'draft') return { ok: false as const, status: 409, error: 'This transmittal has been sent; put these claims in a new one.' };
    const [hmo] = await tx.select().from(hmos).where(and(eq(hmos.tenantId, tenantId), eq(hmos.id, batch.hmoId)));
    if (!hmo) return { ok: false as const, status: 404, error: 'HMO not found' };
    const current = await linesOf(tx, batch.id);
    const have = new Set(current.map((c) => c.invoiceId));
    const ids = hexIds(invoiceIds).filter((id) => !have.has(id));
    if (!ids.length) return { ok: true as const, added: 0 };
    const built = await lockClaimLines(tx, tenantId, hmo, ids);
    if (!built.ok) return built;
    const next = current.length ? Math.max(...current.map((c) => c.position)) + 1 : 0;
    await tx.insert(hmoClaimBatchClaims).values(built.lines.map((l, i) => ({ ...l, id: newId(), batchId: batch.id, position: next + i })));
    await tx.update(invoices).set({ insuranceBatchId: batch.id, updatedAt: new Date() }).where(and(eq(invoices.tenantId, tenantId), inArray(invoices.id, ids)));
    await setTotalClaimed(tx, batch.id);
    return { ok: true as const, added: ids.length };
  });
}

export interface ClaimInvoiceState {
  /** What is still owed on the bill now. */
  balance: number;
  status: string;
  /** Why the claim can't be paid as it stands, in words; null when it can. */
  problem: string | null;
  /**
   * The tax the payer is likely to withhold on what is left of a waiting claim, at the payer's
   * rates today (null when no rates were given or the claim isn't waiting).
   */
  suggestedWithheld: number | null;
}

type ClaimLike = { invoice: string; amount: number; paid: number; withheld: number; status: string };

/**
 * Each claim's bill as it is now: a claim waiting on more than the bill still owes can't be
 * posted. With the payer's `rates`, also what it is likely to withhold on the rest of each claim.
 */
export async function claimInvoiceStates(tenantId: string, claims: ClaimLike[], rates?: Rates | null, db: DbOrTx = getDb()): Promise<Record<string, ClaimInvoiceState>> {
  const ids = hexIds(claims.map((c) => c.invoice));
  const rows = ids.length
    ? await db
        .select({
          id: invoices.id,
          status: invoices.status,
          total: invoices.total,
          outstandingBalance: invoices.outstandingBalance,
          subtotal: invoices.subtotal,
          professionalFee: invoices.professionalFee,
          taxBreakdown: invoices.taxBreakdown,
        })
        .from(invoices)
        .where(and(eq(invoices.tenantId, tenantId), inArray(invoices.id, ids)))
    : [];
  const byId = new Map(rows.map((i) => [i.id, i]));
  const out: Record<string, ClaimInvoiceState> = {};
  for (const c of claims) {
    const key = String(c.invoice);
    const inv = byId.get(lower(key));
    if (!inv) {
      out[key] = { balance: 0, status: 'missing', problem: 'The invoice is no longer on file.', suggestedWithheld: null };
      continue;
    }
    const balance = roundMoney(Number(inv.outstandingBalance ?? inv.total) || 0);
    const left = roundMoney(c.amount - c.paid - c.withheld);
    let problem: string | null = null;
    if (c.status === 'pending') {
      if (inv.status === 'refunded') problem = 'The invoice was refunded.';
      else if (balance + PAYMENT_EPSILON < left) problem = balance <= 0 ? 'The invoice has since been paid in full.' : `The invoice now owes only ${balance.toFixed(2)}.`;
    }
    const suggestedWithheld = rates && c.status === 'pending' ? Math.min(withholdingOn(inv, c.amount, rates), Math.max(0, left)) : null;
    out[key] = { balance, status: inv.status, problem, suggestedWithheld };
  }
  return out;
}

const asClaim = (l: ClaimLineRow): ClaimLike => ({ invoice: l.invoiceId, amount: l.amount, paid: l.paid, withheld: l.withheld, status: l.status });

/**
 * Mark a draft as sent to the HMO: dated, with the date payment is due by the HMO's terms.
 * Refused while a claim no longer matches its bill (refunded, or paid since by someone else),
 * so the payer is never sent a claim the clinic can't take payment on.
 */
export async function submitBatch(tenantId: string, batchId: string, db: DbOrTx = getDb()): Promise<{ ok: true } | Fail> {
  return db.transaction(async (tx) => {
    const batch = await lockBatch(tx, tenantId, batchId);
    if (!batch) return { ok: false as const, status: 404, error: 'Transmittal not found' };
    if (batch.status !== 'draft') return { ok: false as const, status: 409, error: 'This transmittal has already been sent.' };
    const lines = await linesOf(tx, batch.id);
    if (!lines.length) return { ok: false as const, status: 400, error: 'There are no claims in this transmittal.' };
    const states = await claimInvoiceStates(tenantId, lines.map(asClaim), null, tx);
    const stale = lines.filter((c) => states[c.invoiceId]?.problem);
    if (stale.length) {
      return {
        ok: false as const,
        status: 409,
        error: `Take out ${stale.map((c) => c.invoiceNumber).join(', ')} first: ${states[stale[0].invoiceId]!.problem!.toLowerCase()}`,
      };
    }
    const [hmo] = await tx.select({ paymentTermsDays: hmos.paymentTermsDays }).from(hmos).where(and(eq(hmos.tenantId, tenantId), eq(hmos.id, batch.hmoId)));
    const now = new Date();
    await tx
      .update(hmoClaimBatches)
      .set({ status: 'submitted', submittedAt: now, dueAt: dueDate(now, hmo?.paymentTermsDays ?? 30), updatedAt: now })
      .where(eq(hmoClaimBatches.id, batch.id));
    await tx
      .update(invoices)
      .set({ insuranceSubmittedAt: now, updatedAt: now })
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.insuranceBatchId, batch.id)));
    return { ok: true as const };
  });
}

/** Take a claim out of a draft, back to the claims still to send. An emptied draft is deleted. */
export async function removeClaim(tenantId: string, batchId: string, invoiceId: string, db: DbOrTx = getDb()): Promise<{ ok: true; deleted: boolean } | Fail> {
  return db.transaction(async (tx) => {
    const batch = await lockBatch(tx, tenantId, batchId);
    if (!batch) return { ok: false as const, status: 404, error: 'Transmittal not found' };
    if (batch.status !== 'draft') return { ok: false as const, status: 409, error: 'Claims can only be taken out before the transmittal is sent.' };
    const removed = isHexId(lower(invoiceId))
      ? await tx
          .delete(hmoClaimBatchClaims)
          .where(and(eq(hmoClaimBatchClaims.batchId, batch.id), eq(hmoClaimBatchClaims.invoiceId, lower(invoiceId))))
          .returning({ id: hmoClaimBatchClaims.id })
      : [];
    if (!removed.length) return { ok: false as const, status: 404, error: 'That claim isn’t in this transmittal.' };
    await tx
      .update(invoices)
      .set({ insuranceBatchId: null, updatedAt: new Date() })
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, lower(invoiceId)), eq(invoices.insuranceBatchId, batch.id)));
    const [{ n }] = await tx.select({ n: count() }).from(hmoClaimBatchClaims).where(eq(hmoClaimBatchClaims.batchId, batch.id));
    // An empty draft is nothing; it goes, and its number is simply never sent.
    if (!n) await tx.delete(hmoClaimBatches).where(eq(hmoClaimBatches.id, batch.id));
    else await setTotalClaimed(tx, batch.id);
    return { ok: true as const, deleted: !n };
  });
}

/** Throw a draft away: every claim goes back to the claims still to send. */
export async function discardDraft(tenantId: string, batchId: string, db: DbOrTx = getDb()): Promise<{ ok: true; claims: number } | Fail> {
  return db.transaction(async (tx) => {
    const batch = await lockBatch(tx, tenantId, batchId);
    if (!batch) return { ok: false as const, status: 404, error: 'Transmittal not found' };
    if (batch.status !== 'draft') return { ok: false as const, status: 409, error: 'A transmittal that has been sent can’t be thrown away; close it instead.' };
    const [{ n }] = await tx.select({ n: count() }).from(hmoClaimBatchClaims).where(eq(hmoClaimBatchClaims.batchId, batch.id));
    await tx
      .update(invoices)
      .set({ insuranceBatchId: null, updatedAt: new Date() })
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.insuranceBatchId, batch.id)));
    await tx.delete(hmoClaimBatches).where(eq(hmoClaimBatches.id, batch.id));
    return { ok: true as const, claims: n };
  });
}

/**
 * Why an invoice's amounts can't change or it can't be refunded right now: its claim is in a
 * transmittal and the payer hasn't answered. Null when nothing holds it.
 */
export async function claimHold(
  tenantId: string,
  invoice: { _id: unknown; insurance?: { batch?: unknown } | null },
  doing: 'change' | 'refund',
  db: DbOrTx = getDb()
): Promise<string | null> {
  const batchId = invoice.insurance?.batch ? lower(String(invoice.insurance.batch)) : '';
  if (!isHexId(batchId)) return null;
  const [batch] = await db
    .select({ batchNumber: hmoClaimBatches.batchNumber, hmoName: hmoClaimBatches.hmoName, status: hmoClaimBatches.status })
    .from(hmoClaimBatches)
    .where(and(eq(hmoClaimBatches.tenantId, tenantId), eq(hmoClaimBatches.id, batchId)));
  if (!batch) return null;
  const [line] = await db
    .select({ status: hmoClaimBatchClaims.status })
    .from(hmoClaimBatchClaims)
    .where(and(eq(hmoClaimBatchClaims.batchId, batchId), eq(hmoClaimBatchClaims.invoiceId, lower(String(invoice._id)))))
    .limit(1);
  if (!line || line.status !== 'pending') return null;
  const verb = doing === 'refund' ? 'refund it' : 'change its amounts';
  if (batch.status === 'draft') {
    return `This bill is in draft transmittal ${batch.batchNumber} to ${batch.hmoName}. Take it out of the transmittal first, then ${verb}.`;
  }
  if (!WAITING_STATUSES.includes(batch.status)) return null;
  return `This bill was sent to ${batch.hmoName} in transmittal ${batch.batchNumber}. Record their answer there first (paid or refused), then ${verb}.`;
}

const BUSY_ERROR = 'Someone else is recording a payment on this transmittal or closing it right now. Wait a moment, reload, and check it before posting again.';
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Run `work` holding the transmittal's row. A transmittal another request holds right now gets a
 * 409 instead of waiting, so a double-clicked payment is never posted twice.
 */
async function withBatchHeld<T>(
  db: DbOrTx,
  tenantId: string,
  batchId: string,
  work: (tx: DbOrTx, batch: BatchRowDb) => Promise<T | Fail>
): Promise<T | Fail> {
  try {
    return await db.transaction(async (tx) => {
      const batch = await lockBatch(tx, tenantId, batchId, { noWait: true });
      if (!batch) return { ok: false as const, status: 404, error: 'Transmittal not found' };
      return work(tx, batch);
    });
  } catch (error) {
    if (pgError(error)?.code === LOCK_NOT_AVAILABLE) return { ok: false, status: 409, error: BUSY_ERROR };
    throw error;
  }
}

export interface RemitLine {
  invoiceId: string;
  /** Money received for this claim, net of withholding. */
  paid: number;
  withheld: number;
  denied?: boolean;
  denialReason?: string;
}

type RemitResult = { ok: true; posted: number; failed: { invoiceNumber: string; error: string }[] };

/**
 * Record what the HMO paid against a sent transmittal. Each claim's payment and withheld tax are
 * posted to its invoice as an HMO payment and a creditable-withholding payment; a denied claim
 * goes back to the patient to pay. Claims that fail (an invoice changed, or the amount is more
 * than is owed) are reported and left as they were.
 */
export async function recordRemittance(
  opts: {
    tenantId: string;
    batchId: string;
    userId: string;
    date: Date;
    reference?: string;
    form2307Received: boolean;
    notes?: string;
    lines: RemitLine[];
  },
  db: DbOrTx = getDb()
): Promise<RemitResult | Fail> {
  const nowPaid: InvoiceRow[] = [];
  const result = await withBatchHeld<RemitResult>(db, opts.tenantId, opts.batchId, async (tx, batch) => {
    if (batch.status === 'draft') return { ok: false, status: 409, error: 'Send the transmittal before recording a payment on it.' };
    if (batch.status === 'closed') return { ok: false, status: 409, error: 'This transmittal is closed.' };

    const lines = await linesOf(tx, batch.id);
    const failed: { invoiceNumber: string; error: string }[] = [];
    let posted = 0;
    let net = 0;
    let withheld = 0;
    const ref = [batch.batchNumber, opts.reference?.trim()].filter(Boolean).join(' · ');
    const userId = isHexId(lower(opts.userId)) ? lower(opts.userId) : null;

    for (const l of opts.lines) {
      const claim = lines.find((c) => c.invoiceId === lower(l.invoiceId));
      if (!claim || claim.status === 'paid' || claim.status === 'denied') continue;
      const paid = roundMoney(Math.max(0, l.paid));
      const wht = roundMoney(Math.max(0, l.withheld));

      if (l.denied && paid + wht <= 0) {
        claim.status = 'denied';
        claim.denialReason = l.denialReason?.trim() || null;
        await tx.update(hmoClaimBatchClaims).set({ status: 'denied', denialReason: claim.denialReason }).where(eq(hmoClaimBatchClaims.id, claim.id));
        await tx
          .update(invoices)
          .set({ insuranceStatus: 'rejected', insuranceDenialReason: claim.denialReason ?? '', updatedAt: new Date() })
          .where(and(eq(invoices.tenantId, opts.tenantId), eq(invoices.id, claim.invoiceId)));
        posted += 1;
        continue;
      }
      if (paid + wht <= 0) continue;

      const settled = claim.paid + claim.withheld + paid + wht >= claim.amount - PAYMENT_EPSILON;
      const payments = [
        { method: 'hmo' as const, amount: paid, date: opts.date, referenceNo: ref, processedBy: userId, notes: `${batch.hmoName} transmittal ${batch.batchNumber}` },
        {
          method: 'cwt' as const,
          amount: wht,
          date: opts.date,
          referenceNo: ref,
          processedBy: userId,
          notes: `Withheld by ${batch.hmoName}${opts.form2307Received ? '; Form 2307 received' : '; Form 2307 to follow'}`,
        },
      ].filter((p) => p.amount > 0);
      const posting = await addInvoicePayments(
        opts.tenantId,
        claim.invoiceId,
        payments,
        {
          insuranceStatus: settled || l.denied ? 'paid' : 'approved',
          insurancePaidAmount: roundMoney(claim.paid + paid),
          insuranceWithheldAmount: roundMoney(claim.withheld + wht),
          ...(l.denied && l.denialReason ? { insuranceDenialReason: l.denialReason.trim() } : {}),
        },
        tx
      );
      if (!posting.ok) {
        failed.push({ invoiceNumber: claim.invoiceNumber ?? '', error: posting.error });
        continue;
      }
      if (posting.before !== 'paid' && posting.row.status === 'paid') nowPaid.push(posting.row);
      claim.paid = roundMoney(claim.paid + paid);
      claim.withheld = roundMoney(claim.withheld + wht);
      // Paid in part and the rest refused: the patient owes the difference.
      claim.status = settled ? 'paid' : l.denied ? 'short_paid' : 'pending';
      if (l.denied && l.denialReason) claim.denialReason = l.denialReason.trim();
      await tx
        .update(hmoClaimBatchClaims)
        .set({ paid: claim.paid, withheld: claim.withheld, status: claim.status, denialReason: claim.denialReason })
        .where(eq(hmoClaimBatchClaims.id, claim.id));
      net += paid;
      withheld += wht;
      posted += 1;
    }

    if (net + withheld > 0) {
      const [{ next }] = await tx
        .select({ next: sql<number>`coalesce(max(${hmoClaimBatchRemittances.position}) + 1, 0)`.mapWith(Number) })
        .from(hmoClaimBatchRemittances)
        .where(eq(hmoClaimBatchRemittances.batchId, batch.id));
      await tx.insert(hmoClaimBatchRemittances).values({
        id: newId(),
        batchId: batch.id,
        position: next,
        date: opts.date,
        reference: opts.reference?.trim() || null,
        net: roundMoney(net),
        withheld: roundMoney(withheld),
        form2307Received: opts.form2307Received,
        recordedById: userId,
        notes: opts.notes?.trim() || null,
      });
    }
    const done = lines.every((c) => c.status === 'paid' || c.status === 'denied' || c.status === 'short_paid');
    const any = lines.some((c) => c.paid + c.withheld > 0 || c.status === 'denied');
    await tx
      .update(hmoClaimBatches)
      .set({ status: done ? 'paid' : any ? 'partial' : batch.status, postingSince: null, updatedAt: new Date() })
      .where(eq(hmoClaimBatches.id, batch.id));
    return { ok: true, posted, failed };
  });
  if (result.ok && nowPaid.length) for (const doc of await invoiceDocs(nowPaid)) announceInvoicePaid(doc);
  return result;
}

/** Close a transmittal by hand (e.g. the HMO won't pay the rest); open claims go back to the patient. */
export async function closeBatch(tenantId: string, batchId: string, db: DbOrTx = getDb()): Promise<{ ok: true } | Fail> {
  return withBatchHeld<{ ok: true }>(db, tenantId, batchId, async (tx, batch) => {
    if (batch.status === 'draft') return { ok: false, status: 409, error: 'Throw a draft away instead; it was never sent.' };
    if (batch.status === 'closed') return { ok: false, status: 409, error: 'This transmittal is already closed.' };
    for (const c of await linesOf(tx, batch.id)) {
      if (c.status !== 'pending') continue;
      // Part paid: the payer's part is over and the rest stays on the bill. Unpaid: refused.
      const partPaid = c.paid + c.withheld > 0;
      const denialReason = c.denialReason || (partPaid ? 'Transmittal closed with the rest unpaid' : 'Transmittal closed unpaid');
      await tx
        .update(hmoClaimBatchClaims)
        .set({ status: partPaid ? 'short_paid' : 'denied', denialReason })
        .where(eq(hmoClaimBatchClaims.id, c.id));
      await tx
        .update(invoices)
        .set({ insuranceStatus: partPaid ? 'paid' : 'rejected', insuranceDenialReason: denialReason, updatedAt: new Date() })
        .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, c.invoiceId)));
    }
    await tx.update(hmoClaimBatches).set({ status: 'closed', postingSince: null, updatedAt: new Date() }).where(eq(hmoClaimBatches.id, batch.id));
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Reading a transmittal
// ---------------------------------------------------------------------------

export const claimLineDoc = (l: ClaimLineRow) =>
  compact({
    invoice: l.invoiceId,
    invoiceNumber: l.invoiceNumber,
    patientName: l.patientName,
    memberId: l.memberId,
    loaNumber: l.loaNumber,
    amount: l.amount,
    paid: l.paid,
    withheld: l.withheld,
    suggestedWithheld: l.suggestedWithheld,
    status: l.status,
    denialReason: l.denialReason,
  });

/**
 * One transmittal as the API shows it: claims in order, remittances (recordedBy as { _id, name })
 * and createdBy ({ _id, name }); `hmo` is the payer's id.
 */
export async function getBatch(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<Record<string, any> | null> {
  if (!isHexId(lower(id))) return null;
  const [batch] = await db
    .select()
    .from(hmoClaimBatches)
    .where(and(eq(hmoClaimBatches.tenantId, tenantId), eq(hmoClaimBatches.id, lower(id))));
  if (!batch) return null;
  const [lines, remits] = await Promise.all([
    linesOf(db, batch.id),
    db.select().from(hmoClaimBatchRemittances).where(eq(hmoClaimBatchRemittances.batchId, batch.id)).orderBy(asc(hmoClaimBatchRemittances.position)),
  ]);
  const userIds = hexIds([batch.createdById, ...remits.map((r) => r.recordedById)]);
  const names = new Map(
    (userIds.length ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : []).map((u) => [u.id, { _id: u.id, name: u.name }])
  );
  const { id: _id, hmoId, createdById, postingSince: _p, ...rest } = batch;
  return compact({
    _id,
    ...rest,
    hmo: hmoId,
    claims: lines.map(claimLineDoc),
    remittances: remits.map((r) =>
      compact({
        _id: r.id,
        date: r.date,
        reference: r.reference,
        net: r.net,
        withheld: r.withheld,
        form2307Received: r.form2307Received,
        recordedBy: r.recordedById ? (names.get(r.recordedById) ?? null) : undefined,
        notes: r.notes,
      })
    ),
    createdBy: createdById ? (names.get(createdById) ?? null) : undefined,
  });
}

// ---------------------------------------------------------------------------
// The claims page
// ---------------------------------------------------------------------------

type LineSums = Pick<ClaimLineRow, 'amount' | 'paid' | 'withheld' | 'status'>;
const outstandingOf = (claims: LineSums[]) =>
  roundMoney(claims.filter((c) => c.status === 'pending').reduce((s, c) => s + c.amount - (c.paid || 0) - (c.withheld || 0), 0));

/** The submittedAt range for transmittals sent between minDays and maxDays ago. */
function sentRange(key: OwedAgingKey, now: Date): SQL[] {
  const b = OWED_AGING.find((a) => a.key === key)!;
  const conds: SQL[] = [];
  if (b.minDays > 0) conds.push(lte(hmoClaimBatches.submittedAt, new Date(now.getTime() - b.minDays * DAY)));
  if (b.maxDays !== null) conds.push(gt(hmoClaimBatches.submittedAt, new Date(now.getTime() - (b.maxDays + 1) * DAY)));
  return conds;
}

async function linesByBatch(db: DbOrTx, batchIds: string[]): Promise<Map<string, ClaimLineRow[]>> {
  const out = new Map<string, ClaimLineRow[]>();
  if (!batchIds.length) return out;
  const rows = await db.select().from(hmoClaimBatchClaims).where(inArray(hmoClaimBatchClaims.batchId, batchIds)).orderBy(asc(hmoClaimBatchClaims.position));
  for (const r of rows) out.set(r.batchId, [...(out.get(r.batchId) ?? []), r]);
  return out;
}

/** Transmittals, one page at a time. Waiting views list the oldest sent first. */
export async function listBatches(
  opts: {
    tenantId: string;
    show: BatchShow | null;
    hmo: string | null;
    aging: OwedAgingKey | null;
    search: string;
    page: number;
    limit: number;
  },
  db: DbOrTx = getDb()
): Promise<{ rows: BatchRow[]; total: number }> {
  const now = new Date();
  const where: (SQL | undefined)[] = [eq(hmoClaimBatches.tenantId, opts.tenantId)];
  if (opts.show === 'waiting' || opts.show === 'overdue' || opts.aging) where.push(inArray(hmoClaimBatches.status, WAITING_STATUSES));
  if (opts.show === 'overdue') where.push(lt(hmoClaimBatches.dueAt, now));
  if (opts.show === 'draft') where.push(eq(hmoClaimBatches.status, 'draft'));
  if (opts.show === 'done') where.push(inArray(hmoClaimBatches.status, ['paid', 'closed']));
  if (opts.aging) where.push(...sentRange(opts.aging, now));
  if (opts.hmo) where.push(isHexId(lower(opts.hmo)) ? eq(hmoClaimBatches.hmoId, lower(opts.hmo)) : sql`false`);
  const q = opts.search.trim();
  if (q) {
    const pattern = likeText(q);
    const inLines = sql`exists (select 1 from ${hmoClaimBatchClaims} c where c.batch_id = ${sql.raw('"hmo_claim_batches"."id"')}
      and (c.patient_name ilike ${pattern} or c.invoice_number ilike ${pattern} or c.loa_number ilike ${pattern}))`;
    where.push(or(ilike(hmoClaimBatches.batchNumber, pattern), ilike(hmoClaimBatches.hmoName, pattern), inLines));
  }
  const filter = and(...where);
  const waitingView = opts.show === 'waiting' || opts.show === 'overdue' || Boolean(opts.aging);
  const [batches, [{ n }]] = await Promise.all([
    db
      .select()
      .from(hmoClaimBatches)
      .where(filter)
      .orderBy(...(waitingView ? [sql`${hmoClaimBatches.submittedAt} asc nulls first`, asc(hmoClaimBatches.id)] : [desc(hmoClaimBatches.createdAt), desc(hmoClaimBatches.id)]))
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db.select({ n: count() }).from(hmoClaimBatches).where(filter),
  ]);
  const lines = await linesByBatch(db, batches.map((b) => b.id));
  return {
    total: n,
    rows: batches.map((b) => {
      const claims = lines.get(b.id) ?? [];
      return {
        _id: b.id,
        hmoId: b.hmoId,
        hmoName: b.hmoName,
        batchNumber: b.batchNumber,
        status: b.status,
        claims: claims.length,
        refused: claims.filter((c) => c.status === 'denied' || c.status === 'short_paid').length,
        totalClaimed: b.totalClaimed,
        received: roundMoney(claims.reduce((s, c) => s + (c.paid || 0) + (c.withheld || 0), 0)),
        outstanding: outstandingOf(claims),
        submittedAt: b.submittedAt ? b.submittedAt.toISOString() : null,
        dueAt: b.dueAt ? b.dueAt.toISOString() : null,
        overdue: Boolean(b.dueAt && WAITING_STATUSES.includes(b.status) && b.dueAt.getTime() < now.getTime()),
        createdAt: b.createdAt.toISOString(),
      };
    }),
  };
}

/**
 * The three answers the claims page opens with, from every record (never one page of them):
 * what is still to send, what payers owe and how late, and how each payer is doing.
 */
export async function hmoInsights(tenantId: string, db: DbOrTx = getDb()): Promise<HmoInsights> {
  const now = new Date();
  const yearAgo = new Date(now.getTime() - 365 * DAY);
  const monthAgo = new Date(now.getTime() - 30 * DAY);

  const owedExpr = sql`greatest(0, round(coalesce(${invoices.outstandingBalance}, ${invoices.total}), 2))`;
  const coveredExpr = sql`coalesce(${invoices.insuranceCoverageAmount}, 0)`;
  const amountExpr = sql`(case when ${coveredExpr} > 0 then least(${coveredExpr}, ${owedExpr}) else ${owedExpr} end)`;
  const problemExpr = sql<string>`case
    when ${hmos.id} is null then 'unlisted'
    when ${amountExpr} <= 0 then 'nothing'
    when ${hmos.requiresLoa} and btrim(coalesce(${invoices.insuranceLoaNumber}, '')) = '' then 'loa'
    else 'ready' end`;
  const remitAmount = sql`(coalesce(${hmoClaimBatchRemittances.net}, 0) + coalesce(${hmoClaimBatchRemittances.withheld}, 0))`;
  const remitDays = sql`greatest(0, extract(epoch from (${hmoClaimBatchRemittances.date} - ${hmoClaimBatches.submittedAt})) / 86400)`;
  const recent = sql`${hmoClaimBatchRemittances.date} >= ${monthAgo.toISOString()}::timestamptz`;

  const [toSendRows, waiting, [{ drafts }], paidRows, payers] = await Promise.all([
    db
      .select({
        hmo: hmos.id,
        problem: problemExpr,
        n: count(),
        amount: sql<string>`coalesce(sum(${amountExpr}), 0)`,
        oldest: sql<string>`min(${invoices.createdAt})`,
      })
      .from(invoices)
      .leftJoin(hmos, and(eq(hmos.id, invoices.insuranceHmoId), eq(hmos.tenantId, tenantId)))
      .where(openClaim(tenantId))
      .groupBy(sql`1`, sql`2`),
    db
      .select({ id: hmoClaimBatches.id, hmo: hmoClaimBatches.hmoId, submittedAt: hmoClaimBatches.submittedAt, dueAt: hmoClaimBatches.dueAt })
      .from(hmoClaimBatches)
      .where(and(eq(hmoClaimBatches.tenantId, tenantId), inArray(hmoClaimBatches.status, WAITING_STATUSES))),
    db.select({ drafts: count() }).from(hmoClaimBatches).where(and(eq(hmoClaimBatches.tenantId, tenantId), eq(hmoClaimBatches.status, 'draft'))),
    db
      .select({
        hmo: hmoClaimBatches.hmoId,
        weighted: sql<string>`coalesce(sum(${remitAmount} * ${remitDays}), 0)`,
        amount: sql<string>`coalesce(sum(${remitAmount}), 0)`,
        net30: sql<string>`coalesce(sum(case when ${recent} then coalesce(${hmoClaimBatchRemittances.net}, 0) else 0 end), 0)`,
        withheld30: sql<string>`coalesce(sum(case when ${recent} then coalesce(${hmoClaimBatchRemittances.withheld}, 0) else 0 end), 0)`,
      })
      .from(hmoClaimBatchRemittances)
      .innerJoin(hmoClaimBatches, eq(hmoClaimBatches.id, hmoClaimBatchRemittances.batchId))
      .where(and(eq(hmoClaimBatches.tenantId, tenantId), isNotNull(hmoClaimBatches.submittedAt), gte(hmoClaimBatchRemittances.date, yearAgo)))
      .groupBy(hmoClaimBatches.hmoId),
    db.select({ id: hmos.id, name: hmos.name, active: hmos.active, paymentTermsDays: hmos.paymentTermsDays }).from(hmos).where(eq(hmos.tenantId, tenantId)),
  ]);
  const waitingLines = await linesByBatch(db, waiting.map((b) => b.id));

  const toSend: HmoInsights['toSend'] = { count: 0, amount: 0, ready: 0, readyAmount: 0, needLoa: 0, unlisted: 0, oldestAt: null };
  const perHmo = new Map<string, { owed: number; pastDue: number; toSend: number; toSendAmount: number; daysToPay: number | null }>();
  const slot = (id: string) => {
    let s = perHmo.get(id);
    if (!s) perHmo.set(id, (s = { owed: 0, pastDue: 0, toSend: 0, toSendAmount: 0, daysToPay: null }));
    return s;
  };
  let oldest: Date | null = null;
  for (const r of toSendRows) {
    const amount = Number(r.amount);
    toSend.count += r.n;
    toSend.amount += amount;
    if (r.problem === 'ready') {
      toSend.ready += r.n;
      toSend.readyAmount += amount;
    } else if (r.problem === 'loa') toSend.needLoa += r.n;
    else if (r.problem === 'unlisted') toSend.unlisted += r.n;
    const first = r.oldest ? new Date(r.oldest) : null;
    if (first && (!oldest || first < oldest)) oldest = first;
    if (r.hmo) {
      const s = slot(r.hmo);
      s.toSend += r.n;
      s.toSendAmount += amount;
    }
  }
  toSend.amount = roundMoney(toSend.amount);
  toSend.readyAmount = roundMoney(toSend.readyAmount);
  toSend.oldestAt = oldest ? oldest.toISOString() : null;

  const aging = new Map<OwedAgingKey, { amount: number; batches: number }>(OWED_AGING.map((a) => [a.key, { amount: 0, batches: 0 }]));
  const owed: HmoInsights['owed'] = { amount: 0, batches: 0, pastDue: { amount: 0, batches: 0 }, aging: [] };
  for (const b of waiting) {
    const out = outstandingOf(waitingLines.get(b.id) ?? []);
    if (out <= 0) continue;
    owed.amount += out;
    owed.batches += 1;
    const days = Math.max(0, Math.floor((now.getTime() - (b.submittedAt ?? now).getTime()) / DAY));
    const a = aging.get(owedAgingOf(days))!;
    a.amount += out;
    a.batches += 1;
    const late = Boolean(b.dueAt && b.dueAt < now);
    if (late) {
      owed.pastDue.amount += out;
      owed.pastDue.batches += 1;
    }
    const s = slot(b.hmo);
    s.owed += out;
    if (late) s.pastDue += out;
  }
  owed.amount = roundMoney(owed.amount);
  owed.pastDue.amount = roundMoney(owed.pastDue.amount);
  owed.aging = OWED_AGING.map((a) => ({ key: a.key, amount: roundMoney(aging.get(a.key)!.amount), batches: aging.get(a.key)!.batches }));

  const received30 = { amount: 0, withheld: 0 };
  for (const p of paidRows) {
    received30.amount += Number(p.net30) + Number(p.withheld30);
    received30.withheld += Number(p.withheld30);
    if (Number(p.amount) > 0) slot(p.hmo).daysToPay = Math.round(Number(p.weighted) / Number(p.amount));
  }

  const byHmo: HmoInsights['byHmo'] = payers
    .filter((h) => perHmo.has(h.id))
    .map((h) => {
      const s = perHmo.get(h.id)!;
      return {
        hmoId: h.id,
        name: h.name,
        active: h.active,
        termsDays: h.paymentTermsDays,
        owed: roundMoney(s.owed),
        pastDue: roundMoney(s.pastDue),
        toSend: s.toSend,
        toSendAmount: roundMoney(s.toSendAmount),
        daysToPay: s.daysToPay,
      };
    })
    .sort((a, b) => b.owed - a.owed || b.toSendAmount - a.toSendAmount || a.name.localeCompare(b.name));

  return {
    toSend,
    owed,
    drafts,
    received30: { amount: roundMoney(received30.amount), withheld: roundMoney(received30.withheld) },
    byHmo,
  };
}
