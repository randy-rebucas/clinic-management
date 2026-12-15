import 'server-only';

import { and, desc, eq, gte, isNotNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { activationCodes, emcrAccounts, voucherPurchases } from '@/lib/db/schema';

/**
 * eMCR vouchers bought online at /voucher (Postgres). The code is drawn when checkout starts and
 * kept encrypted on the purchase; its activation_codes row is written only when the payment is
 * applied. Storage for lib/emcr/voucher-purchase.ts, lib/emcr/online-vouchers.ts and the
 * platform's online-voucher route.
 */

export type VoucherPurchase = typeof voucherPurchases.$inferSelect;
export type VoucherPurchaseStatus = VoucherPurchase['status'];

const lower = (id: string) => String(id).toLowerCase();

export async function createVoucherPurchase(
  values: { token: string; email: string; amount: number; days: number; codeEncrypted: string },
  db: DbOrTx = getDb()
): Promise<VoucherPurchase> {
  const [row] = await db
    .insert(voucherPurchases)
    .values({ id: newId(), ...values, email: values.email.trim().toLowerCase(), status: 'pending' })
    .returning();
  return row;
}

export async function setVoucherCheckout(id: string, checkoutSessionId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(voucherPurchases).set({ checkoutSessionId, updatedAt: new Date() }).where(eq(voucherPurchases.id, lower(id)));
}

/** The purchase with its encrypted code. Null for a malformed or unknown id. */
export async function getVoucherPurchase(id: string, db: DbOrTx = getDb()): Promise<VoucherPurchase | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db.select().from(voucherPurchases).where(eq(voucherPurchases.id, lower(id)));
  return row ?? null;
}

export async function getVoucherPurchaseByToken(token: string, db: DbOrTx = getDb()): Promise<VoucherPurchase | null> {
  const [row] = await db.select().from(voucherPurchases).where(eq(voucherPurchases.token, token));
  return row ?? null;
}

/** The purchase behind an online code, for redeeming it: its status and how many days it gives. */
export async function voucherPurchaseTerms(id: string, db: DbOrTx = getDb()): Promise<{ status: VoucherPurchaseStatus; days: number } | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .select({ status: voucherPurchases.status, days: voucherPurchases.days })
    .from(voucherPurchases)
    .where(eq(voucherPurchases.id, lower(id)));
  return row ?? null;
}

export type ApplyPaidPurchase =
  | { ok: true; applied: boolean; purchase: VoucherPurchase }
  | { ok: false; error: 'not_found' | 'other_checkout' | 'underpaid' | 'code_collision'; purchase?: VoucherPurchase };

/**
 * Mark a pending purchase paid and write its redeemable code, in one transaction with the
 * purchase row held, so a webhook and the return page applying the same payment at once write
 * one code and flip the purchase once (the second sees it paid: applied false).
 */
export async function applyPaidVoucherPurchase(
  id: string,
  payment: { paid: number; paymentId: string; checkoutSessionId: string; codeHash: string; last4: string },
  now = new Date(),
  db: DbOrTx = getDb()
): Promise<ApplyPaidPurchase> {
  if (!isHexId(lower(id))) return { ok: false, error: 'not_found' };
  return db.transaction(async (tx) => {
    const [purchase] = await tx.select().from(voucherPurchases).where(eq(voucherPurchases.id, lower(id))).for('update');
    if (!purchase) return { ok: false as const, error: 'not_found' as const };
    if (purchase.status === 'paid') return { ok: true as const, applied: false, purchase };
    if (purchase.checkoutSessionId && purchase.checkoutSessionId !== payment.checkoutSessionId) {
      return { ok: false as const, error: 'other_checkout' as const, purchase };
    }
    if (payment.paid + 0.005 < purchase.amount) return { ok: false as const, error: 'underpaid' as const, purchase };

    const [inserted] = await tx
      .insert(activationCodes)
      .values({
        id: newId(),
        codeHash: payment.codeHash,
        codeEncrypted: purchase.codeEncrypted,
        last4: payment.last4,
        purchaseId: purchase.id,
        status: 'unsold',
      })
      .onConflictDoNothing({ target: activationCodes.codeHash })
      .returning({ id: activationCodes.id });
    let codeId = inserted?.id;
    if (!codeId) {
      // Written already (an earlier attempt that failed after the insert), or another code's hash.
      const [existing] = await tx
        .select({ id: activationCodes.id, purchaseId: activationCodes.purchaseId })
        .from(activationCodes)
        .where(eq(activationCodes.codeHash, payment.codeHash));
      if (!existing || existing.purchaseId !== purchase.id) return { ok: false as const, error: 'code_collision' as const, purchase };
      codeId = existing.id;
    }

    const [updated] = await tx
      .update(voucherPurchases)
      .set({ status: 'paid', paidAt: now, paidAmount: payment.paid, paymentId: payment.paymentId, activationCodeId: codeId, updatedAt: now })
      .where(eq(voucherPurchases.id, purchase.id))
      .returning();
    return { ok: true as const, applied: true, purchase: updated };
  });
}

export async function markVoucherEmailed(id: string, now = new Date(), db: DbOrTx = getDb()): Promise<void> {
  await db.update(voucherPurchases).set({ emailedAt: now, updatedAt: now }).where(eq(voucherPurchases.id, lower(id)));
}

/** Correct the buyer's address (support resent the code elsewhere). */
export async function setVoucherEmail(id: string, email: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(voucherPurchases)
    .set({ email: email.trim().toLowerCase(), updatedAt: new Date() })
    .where(eq(voucherPurchases.id, lower(id)));
}

export async function activationCodeStatus(id: string | null, db: DbOrTx = getDb()): Promise<string | null> {
  if (!id) return null;
  const [row] = await db.select({ status: activationCodes.status }).from(activationCodes).where(eq(activationCodes.id, id));
  return row?.status ?? null;
}

/**
 * Unpaid checkouts older than `before` (Mongo dropped them with a 30-day partial TTL index).
 * Paid purchases are the sales record and stay. Returns how many were deleted.
 */
export async function deleteStalePendingPurchases(before: Date, db: DbOrTx = getDb()): Promise<number> {
  const rows = await db
    .delete(voucherPurchases)
    .where(and(eq(voucherPurchases.status, 'pending'), lt(voucherPurchases.createdAt, before)))
    .returning({ id: voucherPurchases.id });
  return rows.length;
}

// ── Platform console ─────────────────────────────────────────────────────────

const soldAmount = sql<number>`coalesce(sum(coalesce(${voucherPurchases.paidAmount}, ${voucherPurchases.amount})), 0)`.mapWith(Number);

export async function onlineVoucherTotals(db: DbOrTx = getDb()): Promise<{ revenue: number; sold: number }> {
  const [row] = await db
    .select({ revenue: soldAmount, sold: sql<number>`count(*)`.mapWith(Number) })
    .from(voucherPurchases)
    .where(eq(voucherPurchases.status, 'paid'));
  return row ?? { revenue: 0, sold: 0 };
}

/** Paid sales per UTC month (`YYYY-MM`) since `from`. */
export async function onlineVoucherSalesByMonth(from: Date, db: DbOrTx = getDb()) {
  const month = sql<string>`to_char(${voucherPurchases.paidAt} at time zone 'UTC', 'YYYY-MM')`;
  return db
    .select({ month, revenue: soldAmount, sold: sql<number>`count(*)`.mapWith(Number) })
    .from(voucherPurchases)
    .where(and(eq(voucherPurchases.status, 'paid'), gte(voucherPurchases.paidAt, from)))
    .groupBy(month);
}

export async function onlineCodesRedeemed(db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(activationCodes)
    .where(and(isNotNull(activationCodes.purchaseId), eq(activationCodes.status, 'redeemed')));
  return row?.n ?? 0;
}

export async function pendingPurchasesSince(since: Date, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(voucherPurchases)
    .where(and(eq(voucherPurchases.status, 'pending'), gte(voucherPurchases.createdAt, since)));
  return row?.n ?? 0;
}

export interface OnlinePurchaseListRow {
  id: string;
  email: string;
  amount: number;
  paidAmount: number | null;
  status: VoucherPurchaseStatus;
  paymentId: string | null;
  createdAt: Date;
  paidAt: Date | null;
  emailedAt: Date | null;
  codeStatus: string | null;
  last4: string | null;
  redeemedAt: Date | null;
  redeemedByPhone: string | null;
}

/**
 * The newest purchases with their code and the redeeming account's phone. `status` filters by
 * pending / unused (paid, code unsold) / redeemed; `q` matches the start of the buyer's email, a
 * PayMongo payment id, or a code's last 4 characters.
 */
export async function listOnlinePurchases(
  opts: { status?: 'pending' | 'unused' | 'redeemed' | ''; q?: string; limit: number },
  db: DbOrTx = getDb()
): Promise<OnlinePurchaseListRow[]> {
  const where: (SQL | undefined)[] = [];
  if (opts.status === 'pending') where.push(eq(voucherPurchases.status, 'pending'));
  else if (opts.status === 'unused') where.push(eq(voucherPurchases.status, 'paid'), eq(activationCodes.status, 'unsold'));
  else if (opts.status === 'redeemed') where.push(eq(voucherPurchases.status, 'paid'), eq(activationCodes.status, 'redeemed'));

  const q = (opts.q ?? '').trim();
  if (q) {
    const prefix = q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
    const any: SQL[] = [sql`${voucherPurchases.email} like ${prefix + '%'}`];
    if (/^pay_[A-Za-z0-9]+$/.test(q)) any.push(eq(voucherPurchases.paymentId, q));
    const tail = q.toUpperCase().replace(/[\s-]/g, '');
    if (/^[A-Z0-9]{4}$/.test(tail)) any.push(eq(activationCodes.last4, tail));
    where.push(or(...any));
  }

  return db
    .select({
      id: voucherPurchases.id,
      email: voucherPurchases.email,
      amount: voucherPurchases.amount,
      paidAmount: voucherPurchases.paidAmount,
      status: voucherPurchases.status,
      paymentId: voucherPurchases.paymentId,
      createdAt: voucherPurchases.createdAt,
      paidAt: voucherPurchases.paidAt,
      emailedAt: voucherPurchases.emailedAt,
      codeStatus: activationCodes.status,
      last4: activationCodes.last4,
      redeemedAt: activationCodes.redeemedAt,
      redeemedByPhone: emcrAccounts.phone,
    })
    .from(voucherPurchases)
    .leftJoin(activationCodes, eq(activationCodes.id, voucherPurchases.activationCodeId))
    .leftJoin(emcrAccounts, eq(emcrAccounts.id, activationCodes.redeemedById))
    .where(and(...where))
    .orderBy(desc(voucherPurchases.createdAt), desc(voucherPurchases.id))
    .limit(opts.limit);
}

