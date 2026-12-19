import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { pgError, UNIQUE_VIOLATION } from '@/lib/db/errors';
import { activationCodes, emcrAccounts, tenants, voucherBatches } from '@/lib/db/schema';
import { emcrAccountsExpiringBetween, ensureEmcrAccountByPhone, findEmcrAccount } from '@/lib/data/emcr-accounts';
import {
  activationCodeCounts,
  batchCodeCounts,
  claimRenewalStep,
  countActiveEmcrAccounts,
  createVoucherBatch,
  emcrActivationRecord,
  markVoucherBatchPaid,
  redemptionsByMonth,
  voidActivationCode,
  voidVoucherBatch,
  type NewVoucherBatch,
} from '@/lib/data/emcr-vouchers';
import { formatActivationCode, grantActivationManually, hashActivationCode, newBatchCodes, readBatchCodes, redeemActivationCode } from '@/lib/emcr/activation';
import { loadVoucherOverview } from '@/lib/emcr/vouchers';
import { loadVoucherBatch } from '@/lib/platform-emcr';
import { resetDb } from './db';

const db = () => getDb();
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-10-21T00:00:00.000Z');
const ADMIN = 'admin@example.test';

let tenantId: string;

async function tenant(name: string, status: 'active' | 'suspended' = 'active') {
  const id = newId();
  await db().insert(tenants).values({ id, name, subdomain: name, displayName: `${name} clinic`, status });
  return id;
}

function batchValues(extra: Partial<NewVoucherBatch> = {}): NewVoucherBatch {
  return {
    batchNumber: `B-${newId().slice(-8)}`,
    tenantId,
    clinicName: 'North clinic',
    plan: 'basic',
    quantity: 3,
    days: 365,
    faceValue: 300,
    wholesalePrice: 200,
    createdBy: ADMIN,
    ...extra,
  };
}

/** A paid batch of `quantity` codes; returns the batch and its codes in clear. */
async function paidBatch(extra: Partial<NewVoucherBatch> = {}) {
  const values = batchValues(extra);
  const { codes, rows } = newBatchCodes(values.quantity);
  const batch = await createVoucherBatch(values, rows);
  await markVoucherBatchPaid(batch.id, { receivedBy: ADMIN, paymentRef: 'OR-1', amountReceived: 600 }, NOW);
  return { batch, codes };
}

const account = async () => (await ensureEmcrAccountByPhone(`+63917${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`))!._id;

beforeEach(async () => {
  await resetDb();
  tenantId = await tenant('north');
});
afterAll(closeDb);

describe('batches', () => {
  it('makes a batch with its codes, encrypted, readable back in order', async () => {
    const { codes, rows } = newBatchCodes(3);
    const batch = await createVoucherBatch(batchValues(), rows);
    expect(batch.status).toBe('unpaid');
    expect(await readBatchCodes(batch.id)).toEqual(codes.map((code) => ({ code: formatActivationCode(code), status: 'unsold' })));
    const stored = await db().select().from(activationCodes).where(eq(activationCodes.batchId, batch.id));
    expect(stored.every((c) => c.tenantId === tenantId && c.codeEncrypted !== c.codeHash && !codes.includes(c.codeEncrypted))).toBe(true);
  });

  it('refuses a taken batch number with a unique violation, and leaves no codes behind', async () => {
    const values = batchValues();
    await createVoucherBatch(values, newBatchCodes(2).rows);
    const error = await createVoucherBatch(values, newBatchCodes(2).rows).catch((e) => e);
    expect(pgError(error)).toMatchObject({ code: UNIQUE_VIOLATION, constraint: 'voucher_batches_batch_number_uq' });
    expect(await db().select().from(activationCodes)).toHaveLength(2);
  });

  it('marks paid once, and voiding stops only the unsold codes', async () => {
    const { batch, codes } = await paidBatch();
    expect(await markVoucherBatchPaid(batch.id, { receivedBy: ADMIN, paymentRef: 'OR-2', amountReceived: 1 }, NOW)).toBe(false);
    expect(await redeemActivationCode(await account(), codes[0], NOW)).toMatchObject({ ok: true });

    expect(await voidActivationCode(batch.id, hashActivationCode(codes[1]), NOW)).toBe(true);
    expect(await voidActivationCode(batch.id, hashActivationCode(codes[1]), NOW)).toBe(false);
    expect(await voidVoucherBatch(batch.id, 'lost', NOW)).toBe(true);
    expect(await voidVoucherBatch(batch.id, 'again', NOW)).toBe(false);

    expect(Object.fromEntries(await batchCodeCounts(batch.id))).toEqual({ redeemed: 1, void: 2 });
    const [row] = await db().select().from(voucherBatches).where(eq(voucherBatches.id, batch.id));
    expect(row).toMatchObject({ status: 'void', voidReason: 'lost', paymentRef: 'OR-1', amountReceived: 600 });
  });
});

describe('redeeming', () => {
  it('refuses unpaid, unknown, used and void codes', async () => {
    const { codes, rows } = newBatchCodes(1);
    const unpaid = await createVoucherBatch(batchValues({ quantity: 1 }), rows);
    const acc = await account();
    expect(await redeemActivationCode(acc, codes[0], NOW)).toEqual({ ok: false, reason: 'not_paid' });
    expect(await redeemActivationCode(acc, 'ABCD-EFGH-JKMN', NOW)).toEqual({ ok: false, reason: 'invalid' });

    await markVoucherBatchPaid(unpaid.id, { receivedBy: ADMIN, paymentRef: 'OR-1', amountReceived: 200 }, NOW);
    expect(await redeemActivationCode(acc, codes[0], NOW)).toMatchObject({ ok: true, clinicName: 'North clinic' });
    expect(await redeemActivationCode(await account(), codes[0], NOW)).toEqual({ ok: false, reason: 'used' });

    const other = await paidBatch({ quantity: 1 });
    await voidVoucherBatch(other.batch.id, 'stolen', NOW);
    expect(await redeemActivationCode(acc, other.codes[0], NOW)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('starts a year from now, stacks the next on the running year, and records history', async () => {
    const { batch, codes } = await paidBatch();
    const acc = await account();
    const first = await redeemActivationCode(acc, codes[0], NOW);
    expect(first).toMatchObject({ ok: true, plan: 'basic', expiresAt: new Date(NOW.getTime() + 365 * DAY) });

    const later = new Date(NOW.getTime() + 100 * DAY);
    const second = await redeemActivationCode(acc, codes[1], later);
    expect(second).toMatchObject({ ok: true, expiresAt: new Date(NOW.getTime() + 730 * DAY) });

    const saved = await findEmcrAccount({ id: acc });
    expect(saved?.activation).toMatchObject({ plan: 'basic', activatedAt: NOW, expiresAt: new Date(NOW.getTime() + 730 * DAY), remindersSent: [] });

    const record = await emcrActivationRecord(acc);
    expect(record?.history).toHaveLength(2);
    expect(record?.history[1]).toMatchObject({
      source: 'code',
      plan: 'basic',
      days: 365,
      batchId: batch.id,
      tenantId,
      at: later.toISOString(),
      expiresAt: new Date(NOW.getTime() + 730 * DAY).toISOString(),
    });
    expect(record?.createdAt).toBeInstanceOf(Date);
  });

  it('counts two codes redeemed at the same moment', async () => {
    const { codes } = await paidBatch();
    const acc = await account();
    const results = await Promise.all([redeemActivationCode(acc, codes[0], NOW), redeemActivationCode(acc, codes[1], NOW)]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect((await findEmcrAccount({ id: acc }))?.activation?.expiresAt).toEqual(new Date(NOW.getTime() + 730 * DAY));
  });

  it('starts over from now after a lapse; plus upgrades, basic never downgrades a running plus year', async () => {
    const acc = await account();
    await grantActivationManually(acc, { days: 10, by: ADMIN, ref: 'goodwill' }, NOW);
    const lapsed = new Date(NOW.getTime() + 20 * DAY);
    const plus = await paidBatch({ plan: 'plus', quantity: 1 });
    expect(await redeemActivationCode(acc, plus.codes[0], lapsed)).toMatchObject({
      ok: true,
      plan: 'plus',
      expiresAt: new Date(lapsed.getTime() + 365 * DAY),
    });
    expect((await findEmcrAccount({ id: acc }))?.activation?.activatedAt).toEqual(lapsed);

    const basic = await paidBatch({ quantity: 1 });
    expect(await redeemActivationCode(acc, basic.codes[0], lapsed)).toMatchObject({ ok: true, plan: 'plus' });

    const history = (await emcrActivationRecord(acc))?.history ?? [];
    expect(history[0]).toMatchObject({ source: 'manual', ref: 'goodwill', by: ADMIN, days: 10 });
  });

  it('a manual grant on a missing account is null', async () => {
    expect(await grantActivationManually(newId(), { days: 5, by: ADMIN }, NOW)).toBeNull();
    expect(await grantActivationManually('not-an-id', { days: 5, by: ADMIN }, NOW)).toBeNull();
  });
});

describe('reports', () => {
  it('counts codes per batch and status, redemptions per month, and active accounts', async () => {
    const { batch, codes } = await paidBatch();
    await redeemActivationCode(await account(), codes[0], new Date('2026-09-15T00:00:00Z'));
    await redeemActivationCode(await account(), codes[1], NOW);

    const counts = await activationCodeCounts();
    expect(counts.find((c) => c.batchId === batch.id && c.status === 'unsold')?.n).toBe(1);
    expect(counts.find((c) => c.batchId === batch.id && c.status === 'redeemed')?.n).toBe(2);

    const months = await redemptionsByMonth({ batchId: batch.id });
    expect(months.map((m) => [m.month, m.n]).sort()).toEqual([
      ['2026-09', 1],
      ['2026-10', 1],
    ]);
    expect((await redemptionsByMonth({ from: new Date('2026-10-01T00:00:00Z') })).map((m) => m.month)).toEqual(['2026-10']);
    expect(await countActiveEmcrAccounts(NOW)).toBe(2);
  });

  it('the console overview and batch page load from Postgres', async () => {
    await tenant('south', 'suspended');
    const { batch, codes } = await paidBatch();
    await redeemActivationCode(await account(), codes[0], new Date());

    const overview = await loadVoucherOverview();
    expect(overview.clinics.map((c) => c.name)).toEqual(['north clinic']);
    expect(overview.batches[0]).toMatchObject({ id: batch.id, redeemed: 1, voided: 0, amountDue: 600, status: 'paid', paymentRef: 'OR-1' });

    const detail = await loadVoucherBatch(batch.id);
    expect(detail).toMatchObject({ id: batch.id, unsold: 2, redeemed: 1, voidedAt: null });
    expect(detail?.redeemedByMonth.at(-1)?.count).toBe(1);
    expect(detail?.firstRedeemedAt).not.toBeNull();
    expect(await loadVoucherBatch(newId())).toBeNull();
  });
});

describe('renewal reminders', () => {
  it('finds enabled accounts ending in the window and claims each step once per expiry', async () => {
    const soon = await account();
    const disabled = await account();
    const far = await account();
    await grantActivationManually(soon, { days: 20, by: ADMIN }, NOW);
    await grantActivationManually(disabled, { days: 20, by: ADMIN }, NOW);
    await grantActivationManually(far, { days: 200, by: ADMIN }, NOW);
    await db().update(emcrAccounts).set({ disabled: true }).where(eq(emcrAccounts.id, disabled));

    const due = await emcrAccountsExpiringBetween(new Date(NOW.getTime() - 7 * DAY), new Date(NOW.getTime() + 31 * DAY), 100);
    expect(due.map((a) => a._id)).toEqual([soon]);
    const expiresAt = due[0].activation!.expiresAt!;

    const claims = await Promise.all([claimRenewalStep(soon, expiresAt, '30'), claimRenewalStep(soon, expiresAt, '30')]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await claimRenewalStep(soon, new Date(expiresAt.getTime() + DAY), '7')).toBe(false);
    expect((await findEmcrAccount({ id: soon }))?.activation?.remindersSent).toEqual(['30']);

    // A renewal starts the reminders over.
    await grantActivationManually(soon, { days: 365, by: ADMIN }, NOW);
    expect((await findEmcrAccount({ id: soon }))?.activation?.remindersSent).toEqual([]);
  });
});
