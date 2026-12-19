import 'server-only';

import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { counters, platformInvoices, tenantPayments, tenants } from '@/lib/db/schema';
import type { BillingIssuer } from '@/lib/platform-config-schema';
import type { PlatformInvoiceBuyer } from '@/lib/domain/PlatformInvoice';

/**
 * DevCom Digital's sales invoices to clinics (Postgres `platform_invoices`), one per
 * subscription payment, and their serial counter (`counters` rows with no tenant). Replaces
 * models/PlatformInvoice. The doc shape is Mongoose's lean invoice: `_id`, null columns left out.
 */

export type PlatformInvoiceRow = typeof platformInvoices.$inferSelect;
export type PlatformInvoiceDoc = Record<string, any> & {
  _id: string;
  orderId: string;
  tenantId: string;
  status: PlatformInvoiceRow['status'];
  plan: string;
  billingCycle: 'monthly' | 'yearly';
  amount: number;
  currency: string;
  paidAt: Date;
  serialNo?: string;
  buyer?: PlatformInvoiceBuyer;
  seller?: BillingIssuer;
  months?: number;
  sponsoredClinic?: string;
};

const lower = (id: string) => id.toLowerCase();

export function platformInvoiceDoc(row: PlatformInvoiceRow): PlatformInvoiceDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    doc[key === 'id' ? '_id' : key] = value;
  }
  return doc as PlatformInvoiceDoc;
}

/** The payment behind an order, with what the invoice needs of its clinic. */
export async function paymentForInvoice(orderId: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({
      payment: tenantPayments,
      tenantId: tenants.id,
      name: tenants.name,
      displayName: tenants.displayName,
      email: tenants.email,
      address: tenants.address,
      billingProfile: tenants.billingProfile,
      expiresAt: tenants.subscriptionExpiresAt,
    })
    .from(tenantPayments)
    .innerJoin(tenants, eq(tenants.id, tenantPayments.tenantId))
    .where(eq(tenantPayments.orderId, orderId))
    .orderBy(asc(tenantPayments.position))
    .limit(1);
  return row ?? null;
}

export type InvoicePlaceholder = Omit<typeof platformInvoices.$inferInsert, 'id'>;

/** The invoice for this order, made as a pending placeholder the first time. */
export async function ensureInvoicePlaceholder(values: InvoicePlaceholder, db: DbOrTx = getDb()): Promise<PlatformInvoiceDoc> {
  await db.insert(platformInvoices).values({ id: newId(), ...values }).onConflictDoNothing({ target: platformInvoices.orderId });
  const [row] = await db.select().from(platformInvoices).where(eq(platformInvoices.orderId, values.orderId)).limit(1);
  return platformInvoiceDoc(row);
}

export async function invoiceByOrder(orderId: string, db: DbOrTx = getDb()): Promise<PlatformInvoiceDoc | null> {
  const [row] = await db.select().from(platformInvoices).where(eq(platformInvoices.orderId, orderId)).limit(1);
  return row ? platformInvoiceDoc(row) : null;
}

/**
 * Take the issuing lock on a pending or held invoice with no serial yet. A lock older than
 * `lockMs` is taken over (a crashed issuer). Null when someone else holds it or it is done.
 */
export async function claimInvoiceForIssue(orderId: string, now: Date, lockMs: number, db: DbOrTx = getDb()): Promise<PlatformInvoiceDoc | null> {
  const [row] = await db
    .update(platformInvoices)
    .set({ lockAt: now, updatedAt: now })
    .where(
      and(
        eq(platformInvoices.orderId, orderId),
        inArray(platformInvoices.status, ['pending', 'held']),
        isNull(platformInvoices.serialNo),
        or(isNull(platformInvoices.lockAt), lt(platformInvoices.lockAt, new Date(now.getTime() - lockMs)))
      )
    )
    .returning();
  return row ? platformInvoiceDoc(row) : null;
}

export async function releaseInvoiceLock(orderId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(platformInvoices).set({ lockAt: null }).where(eq(platformInvoices.orderId, orderId));
}

/** Park a pending or held invoice as held, with the reason. */
export async function holdInvoice(orderId: string, reason: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(platformInvoices)
    .set({ status: 'held', heldReason: reason, lockAt: null, updatedAt: new Date() })
    .where(and(eq(platformInvoices.orderId, orderId), inArray(platformInvoices.status, ['pending', 'held'])));
}

/**
 * Draw the next serial under `key` and mark the invoice issued, in one transaction: a number is
 * used only if the invoice gets it, so the range has no gaps. The counter starts at
 * `serialStart` for a newly registered range. Null (nothing drawn) when the range ends before
 * the next number.
 */
export async function issueWithNextSerial(
  orderId: string,
  key: string,
  range: { start: number; end: number },
  fields: (seq: number) => Pick<PlatformInvoiceRow, 'serialNo' | 'seller' | 'buyer' | 'vatableSales' | 'vatAmount'>,
  now = new Date()
): Promise<PlatformInvoiceDoc | 'range-used-up' | null> {
  return getDb().transaction(async (tx) => {
    // A newly registered range starts where BIR says, even if the counter is behind it.
    await tx.execute(sql`
      INSERT INTO ${counters} (id, tenant_id, key, seq) VALUES (${newId()}, NULL, ${key}, ${range.start - 1})
      ON CONFLICT (tenant_id, key) DO UPDATE SET seq = greatest(${counters.seq}, excluded.seq), updated_at = now()`);
    const drawn = await tx.execute<{ seq: number }>(sql`
      UPDATE ${counters} SET seq = seq + 1, updated_at = now()
      WHERE tenant_id IS NULL AND key = ${key} AND seq + 1 <= ${range.end}
      RETURNING seq`);
    if (!drawn.length) return 'range-used-up' as const;
    const seq = Number(drawn[0].seq);
    const [row] = await tx
      .update(platformInvoices)
      .set({ ...fields(seq), status: 'issued', issuedAt: now, lockAt: null, heldReason: null, updatedAt: now })
      .where(eq(platformInvoices.orderId, orderId))
      .returning();
    if (!row) throw new Error(`Platform invoice for order ${orderId} vanished while issuing`);
    return platformInvoiceDoc(row);
  });
}

/** Cancel the order's invoice unless it already is; an unissued one never takes a serial. */
export async function cancelInvoiceByOrder(orderId: string, reason: string, db: DbOrTx = getDb()): Promise<void> {
  const now = new Date();
  await db
    .update(platformInvoices)
    .set({ status: 'cancelled', cancelledAt: now, cancelledReason: reason, lockAt: null, updatedAt: now })
    .where(and(eq(platformInvoices.orderId, orderId), ne(platformInvoices.status, 'cancelled')));
}

export async function markInvoiceEmailed(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(platformInvoices).set({ emailedAt: new Date() }).where(eq(platformInvoices.id, id));
}

/** Order ids of invoices still waiting (pending or held). */
export async function waitingInvoiceOrders(limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const rows = await db
    .select({ orderId: platformInvoices.orderId })
    .from(platformInvoices)
    .where(inArray(platformInvoices.status, ['pending', 'held']))
    .orderBy(asc(platformInvoices.createdAt))
    .limit(limit);
  return rows.map((r) => r.orderId);
}

/** Completed payments since `since` that have no invoice at all (a crash between activation and issue). */
export async function paymentsWithoutInvoice(since: Date, limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const rows = await db
    .select({ orderId: tenantPayments.orderId })
    .from(tenantPayments)
    .where(
      and(
        eq(tenantPayments.status, 'completed'),
        gte(tenantPayments.paidAt, since),
        sql`not exists (select 1 from ${platformInvoices} pi where pi.order_id = ${tenantPayments.orderId})`
      )
    )
    .orderBy(asc(tenantPayments.paidAt))
    .limit(limit);
  return rows.map((r) => r.orderId);
}

export async function getPlatformInvoice(id: string, db: DbOrTx = getDb()): Promise<PlatformInvoiceDoc | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db.select().from(platformInvoices).where(eq(platformInvoices.id, lower(id))).limit(1);
  return row ? platformInvoiceDoc(row) : null;
}

/** The clinic's issued and cancelled invoices, newest issue first. */
export async function tenantIssuedInvoices(tenantId: string, db: DbOrTx = getDb()): Promise<PlatformInvoiceDoc[]> {
  if (!isHexId(lower(tenantId))) return [];
  const rows = await db
    .select()
    .from(platformInvoices)
    .where(and(eq(platformInvoices.tenantId, lower(tenantId)), inArray(platformInvoices.status, ['issued', 'cancelled'])))
    .orderBy(sql`${platformInvoices.issuedAt} desc nulls last`, desc(platformInvoices.id));
  return rows.map(platformInvoiceDoc);
}

/** One of the clinic's issued or cancelled invoices. */
export async function tenantIssuedInvoice(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<PlatformInvoiceDoc | null> {
  if (!isHexId(lower(tenantId)) || !isHexId(lower(id))) return null;
  const [row] = await db
    .select()
    .from(platformInvoices)
    .where(
      and(
        eq(platformInvoices.id, lower(id)),
        eq(platformInvoices.tenantId, lower(tenantId)),
        inArray(platformInvoices.status, ['issued', 'cancelled'])
      )
    )
    .limit(1);
  return row ? platformInvoiceDoc(row) : null;
}

/** Every invoice of the clinic, by order id (the subscription page's payment rows). */
export async function tenantInvoicesByOrder(tenantId: string, db: DbOrTx = getDb()) {
  if (!isHexId(lower(tenantId))) return new Map<string, { _id: string; serialNo?: string; status: string }>();
  const rows = await db
    .select({ id: platformInvoices.id, orderId: platformInvoices.orderId, serialNo: platformInvoices.serialNo, status: platformInvoices.status })
    .from(platformInvoices)
    .where(eq(platformInvoices.tenantId, lower(tenantId)));
  return new Map(rows.map((r) => [r.orderId, { _id: r.id, ...(r.serialNo ? { serialNo: r.serialNo } : {}), status: r.status }]));
}

/** The last number drawn under a platform counter key (0 when none). */
export async function platformCounterSeq(key: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ seq: counters.seq })
    .from(counters)
    .where(and(isNull(counters.tenantId), eq(counters.key, key)))
    .limit(1);
  return row?.seq ?? 0;
}
