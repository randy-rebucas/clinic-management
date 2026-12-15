import 'server-only';

import { and, asc, desc, eq, gt, gte, ne, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { activationCodes, emcrAccounts, tenants, voucherBatches, type EmcrActivationHistoryEntry } from '@/lib/db/schema';
import { findEmcrAccount, type EmcrAccountLean, type EmcrPlan } from '@/lib/data/emcr-accounts';

/**
 * eMCR vouchers (Postgres): batches of printed activation codes sold to clinics, the codes, and
 * the paid year on an account. Storage for lib/emcr/activation.ts, lib/emcr/vouchers.ts,
 * lib/platform-emcr.ts, the platform voucher routes and the renewal reminders.
 */

export type VoucherBatch = typeof voucherBatches.$inferSelect;
export type ActivationCodeStatus = 'unsold' | 'redeemed' | 'void';

// ── Batches ──────────────────────────────────────────────────────────────────

export async function getVoucherBatch(id: string, db: DbOrTx = getDb()): Promise<VoucherBatch | null> {
  if (!isHexId(id)) return null;
  const [row] = await db.select().from(voucherBatches).where(eq(voucherBatches.id, id.toLowerCase()));
  return row ?? null;
}

/** Every batch, newest first. */
export async function listVoucherBatches(db: DbOrTx = getDb()): Promise<VoucherBatch[]> {
  return db.select().from(voucherBatches).orderBy(desc(voucherBatches.createdAt), desc(voucherBatches.id));
}

export type NewVoucherBatch = Pick<
  typeof voucherBatches.$inferInsert,
  'batchNumber' | 'tenantId' | 'clinicName' | 'plan' | 'quantity' | 'days' | 'faceValue' | 'wholesalePrice' | 'notes' | 'createdBy'
>;

/**
 * A new unpaid batch with its codes, in one transaction: a failure leaves neither. `codes` are the
 * rows for activation_codes without batch or clinic. Throws a unique violation when the batch
 * number is taken.
 */
export async function createVoucherBatch(
  batch: NewVoucherBatch,
  codes: { codeHash: string; codeEncrypted: string; last4: string }[],
  db: DbOrTx = getDb()
): Promise<VoucherBatch> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(voucherBatches)
      .values({ ...batch, status: 'unpaid' })
      .returning();
    for (let i = 0; i < codes.length; i += 500) {
      await tx.insert(activationCodes).values(
        codes.slice(i, i + 500).map((c) => ({ ...c, batchId: row.id, tenantId: row.tenantId, status: 'unsold' as const }))
      );
    }
    return row;
  });
}

/** Cash received: the batch goes from unpaid to paid. False when it wasn't unpaid. */
export async function markVoucherBatchPaid(
  id: string,
  values: { receivedBy: string; paymentRef: string; amountReceived: number; notes?: string },
  now = new Date(),
  db: DbOrTx = getDb()
): Promise<boolean> {
  const rows = await db
    .update(voucherBatches)
    .set({
      status: 'paid',
      paidAt: now,
      receivedBy: values.receivedBy,
      paymentRef: values.paymentRef,
      amountReceived: values.amountReceived,
      ...(values.notes ? { notes: values.notes } : {}),
      updatedAt: now,
    })
    .where(and(eq(voucherBatches.id, id), eq(voucherBatches.status, 'unpaid')))
    .returning({ id: voucherBatches.id });
  return rows.length > 0;
}

/** Void the batch and its unsold codes. False when it was already void. */
export async function voidVoucherBatch(id: string, reason: string, now = new Date(), db: DbOrTx = getDb()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(voucherBatches)
      .set({ status: 'void', voidedAt: now, voidReason: reason, updatedAt: now })
      .where(and(eq(voucherBatches.id, id), ne(voucherBatches.status, 'void')))
      .returning({ id: voucherBatches.id });
    if (!rows.length) return false;
    await tx
      .update(activationCodes)
      .set({ status: 'void', voidedAt: now, updatedAt: now })
      .where(and(eq(activationCodes.batchId, id), eq(activationCodes.status, 'unsold')));
    return true;
  });
}

// ── Codes ────────────────────────────────────────────────────────────────────

/** The batch's codes, encrypted, in the order they were made. */
export async function batchCodesEncrypted(batchId: string, db: DbOrTx = getDb()) {
  return db
    .select({ codeEncrypted: activationCodes.codeEncrypted, status: activationCodes.status })
    .from(activationCodes)
    .where(eq(activationCodes.batchId, batchId))
    .orderBy(asc(activationCodes.id));
}

export async function findActivationCode(codeHash: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({
      id: activationCodes.id,
      batchId: activationCodes.batchId,
      tenantId: activationCodes.tenantId,
      purchaseId: activationCodes.purchaseId,
      status: activationCodes.status,
    })
    .from(activationCodes)
    .where(eq(activationCodes.codeHash, codeHash));
  return row ?? null;
}

/** Mark an unsold code redeemed by the account. False when someone else got it first. */
export async function claimActivationCode(id: string, accountId: string, now = new Date(), db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(activationCodes)
    .set({ status: 'redeemed', redeemedById: accountId, redeemedAt: now, updatedAt: now })
    .where(and(eq(activationCodes.id, id), eq(activationCodes.status, 'unsold')))
    .returning({ id: activationCodes.id });
  return rows.length > 0;
}

/** Give a claimed code back (the account vanished before the year was added). */
export async function releaseActivationCode(id: string, accountId: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(activationCodes)
    .set({ status: 'unsold', redeemedById: null, redeemedAt: null, updatedAt: new Date() })
    .where(and(eq(activationCodes.id, id), eq(activationCodes.redeemedById, accountId)));
}

/** Void one unsold code of a batch. False when no unsold code of the batch has that hash. */
export async function voidActivationCode(batchId: string, codeHash: string, now = new Date(), db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(activationCodes)
    .set({ status: 'void', voidedAt: now, updatedAt: now })
    .where(and(eq(activationCodes.codeHash, codeHash), eq(activationCodes.batchId, batchId), eq(activationCodes.status, 'unsold')))
    .returning({ id: activationCodes.id });
  return rows.length > 0;
}

/** Codes per batch and status, for every batch. */
export async function activationCodeCounts(db: DbOrTx = getDb()) {
  return db
    .select({ batchId: activationCodes.batchId, status: activationCodes.status, n: sql<number>`count(*)`.mapWith(Number) })
    .from(activationCodes)
    .groupBy(activationCodes.batchId, activationCodes.status);
}

/** One batch's codes per status. */
export async function batchCodeCounts(batchId: string, db: DbOrTx = getDb()): Promise<Map<ActivationCodeStatus, number>> {
  const rows = await db
    .select({ status: activationCodes.status, n: sql<number>`count(*)`.mapWith(Number) })
    .from(activationCodes)
    .where(eq(activationCodes.batchId, batchId))
    .groupBy(activationCodes.status);
  return new Map(rows.map((r) => [r.status, r.n]));
}

const monthOf = sql<string>`to_char(${activationCodes.redeemedAt} at time zone 'UTC', 'YYYY-MM')`;

/** Redemptions per UTC month ('YYYY-MM') since `from`, optionally of one batch, with first and last. */
export async function redemptionsByMonth(options: { from?: Date; batchId?: string } = {}, db: DbOrTx = getDb()) {
  return db
    .select({
      month: monthOf,
      n: sql<number>`count(*)`.mapWith(Number),
      first: sql<Date>`min(${activationCodes.redeemedAt})`.mapWith((v) => new Date(v)),
      last: sql<Date>`max(${activationCodes.redeemedAt})`.mapWith((v) => new Date(v)),
    })
    .from(activationCodes)
    .where(
      and(
        eq(activationCodes.status, 'redeemed'),
        options.from ? gte(activationCodes.redeemedAt, options.from) : undefined,
        options.batchId ? eq(activationCodes.batchId, options.batchId) : undefined
      )
    )
    .groupBy(monthOf);
}

// ── The paid year on an account ──────────────────────────────────────────────

export async function countActiveEmcrAccounts(now = new Date(), db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(emcrAccounts)
    .where(gt(emcrAccounts.activationExpiresAt, now));
  return row?.n ?? 0;
}

/** The account's activation history (oldest first) and when it was made, for support. */
export async function emcrActivationRecord(
  accountId: string,
  db: DbOrTx = getDb()
): Promise<{ history: EmcrActivationHistoryEntry[]; createdAt: Date } | null> {
  if (!isHexId(accountId)) return null;
  const [row] = await db
    .select({ history: emcrAccounts.activationHistory, createdAt: emcrAccounts.createdAt })
    .from(emcrAccounts)
    .where(eq(emcrAccounts.id, accountId.toLowerCase()));
  return row ? { history: row.history ?? [], createdAt: row.createdAt } : null;
}

/**
 * Add `days` to the account's year in one statement (so two redemptions at once both count):
 * counted from the current expiry while it is still ahead, else from now. A plus grant upgrades;
 * a basic one never downgrades a running plus year. Reminders start over. `entry` is appended to
 * the history with the new expiry. Null when there is no such account.
 */
export async function extendEmcrActivation(
  accountId: string,
  grant: { plan: EmcrPlan; days: number; entry: Omit<EmcrActivationHistoryEntry, 'expiresAt' | 'at' | 'days' | 'plan'> },
  now = new Date(),
  db: DbOrTx = getDb()
): Promise<EmcrAccountLean | null> {
  if (!isHexId(accountId)) return null;
  const at = sql`${now.toISOString()}::timestamptz`;
  const current = sql`coalesce(${emcrAccounts.activationExpiresAt}, ${at})`;
  const stillActive = sql`(${current} > ${at})`;
  const newExpiry = sql`(greatest(${at}, ${current}) + make_interval(days => ${grant.days}))`;
  const entry = { ...grant.entry, plan: grant.plan, days: grant.days, at: now.toISOString() };
  const [row] = await db
    .update(emcrAccounts)
    .set({
      activationPlan:
        grant.plan === 'plus'
          ? 'plus'
          : sql`case when ${stillActive} and ${emcrAccounts.activationPlan} = 'plus' then 'plus' else 'basic' end`,
      activationActivatedAt: sql`case when ${stillActive} then coalesce(${emcrAccounts.activationActivatedAt}, ${at}) else ${at} end`,
      activationExpiresAt: newExpiry,
      activationRemindersSent: sql`'{}'::text[]`,
      activationHistory: sql`${emcrAccounts.activationHistory} || jsonb_build_array(${JSON.stringify(entry)}::jsonb
        || jsonb_build_object('expiresAt', to_char(${newExpiry} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`,
      updatedAt: now,
    })
    .where(eq(emcrAccounts.id, accountId.toLowerCase()))
    .returning({ id: emcrAccounts.id });
  return row ? findEmcrAccount({ id: row.id }, db) : null;
}

// ── Renewal reminders ────────────────────────────────────────────────────────

/**
 * Record that reminder `step` went out for this expiry. False when it already had, or the expiry
 * changed in the meantime (a voucher was redeemed): overlapping runs never send it twice.
 */
export async function claimRenewalStep(accountId: string, expiresAt: Date, step: string, db: DbOrTx = getDb()): Promise<boolean> {
  const sent = sql`coalesce(${emcrAccounts.activationRemindersSent}, '{}'::text[])`;
  const rows = await db
    .update(emcrAccounts)
    .set({ activationRemindersSent: sql`array_append(${sent}, ${step})` })
    .where(and(eq(emcrAccounts.id, accountId), eq(emcrAccounts.activationExpiresAt, expiresAt), sql`not (${step} = any(${sent}))`))
    .returning({ id: emcrAccounts.id });
  return rows.length > 0;
}

// ── Clinics ──────────────────────────────────────────────────────────────────

/** Active clinics by name, for the batch form. */
export async function activeClinicNames(db: DbOrTx = getDb()) {
  return db
    .select({ id: tenants.id, name: tenants.name, displayName: tenants.displayName })
    .from(tenants)
    .where(eq(tenants.status, 'active'))
    .orderBy(asc(tenants.name));
}
