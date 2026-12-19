import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { activationCodes, voucherPurchases } from '@/lib/db/schema';
import { ensureEmcrAccountByPhone } from '@/lib/data/emcr-accounts';
import { emcrActivationRecord } from '@/lib/data/emcr-vouchers';
import {
  createVoucherPurchase,
  deleteStalePendingPurchases,
  getVoucherPurchase,
  setVoucherCheckout,
} from '@/lib/data/voucher-purchases';
import { encryptData } from '@/lib/encryption';
import { generateActivationCode, ONLINE_SELLER, redeemActivationCode } from '@/lib/emcr/activation';
import { applyVoucherPurchasePayment } from '@/lib/emcr/voucher-purchase';
import { loadOnlinePurchases, loadOnlineVoucherSummary } from '@/lib/emcr/online-vouchers';
import { resetDb } from './db';

const db = () => getDb();
const DAY = 24 * 60 * 60 * 1000;

const account = async () => (await ensureEmcrAccountByPhone(`+63917${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`))!._id;

/** A pending purchase that went to checkout `cs_<n>`; returns it with its code in clear. */
async function purchase(email = 'buyer@example.test', amount = 80) {
  const code = generateActivationCode();
  const p = await createVoucherPurchase({ token: newId() + newId(), email, amount, days: 365, codeEncrypted: encryptData(code) });
  const checkout = `cs_${p.id.slice(-10)}`;
  await setVoucherCheckout(p.id, checkout);
  return { id: p.id, code, checkout };
}

const pay = (p: { id: string; checkout: string }, paid = 80, paymentId = `pay_${p.id.slice(-8)}`) =>
  applyVoucherPurchasePayment({ purpose: 'emcr-voucher', purchaseId: p.id }, paid, paymentId, p.checkout);

beforeEach(resetDb);
afterAll(closeDb);

describe('online voucher purchases', () => {
  it('writes one redeemable code when the same payment is applied twice at once', async () => {
    const p = await purchase();
    const results = await Promise.all([pay(p), pay(p)]);
    expect(results.filter((r) => r.ok && r.applied)).toHaveLength(1);
    expect(results.every((r) => r.ok)).toBe(true);

    const codes = await db().select().from(activationCodes).where(eq(activationCodes.purchaseId, p.id));
    expect(codes).toHaveLength(1);
    expect(codes[0]).toMatchObject({ batchId: null, tenantId: null, status: 'unsold', last4: p.code.slice(-4) });
    expect(await getVoucherPurchase(p.id)).toMatchObject({ status: 'paid', paidAmount: 80, activationCodeId: codes[0].id });
    expect(await pay(p)).toEqual({ ok: true, applied: false });
  });

  it('refuses an underpayment, another checkout and an unknown purchase', async () => {
    const p = await purchase();
    expect(await pay(p, 50)).toMatchObject({ ok: false, retry: false });
    expect(
      await applyVoucherPurchasePayment({ purpose: 'emcr-voucher', purchaseId: p.id }, 80, 'pay_x', 'cs_other')
    ).toMatchObject({ ok: false, retry: false });
    expect(await applyVoucherPurchasePayment({ purpose: 'emcr-voucher', purchaseId: newId() }, 80, 'pay_x', 'cs_x')).toMatchObject({ ok: false });
    expect(await applyVoucherPurchasePayment({ purpose: 'emcr-voucher' }, 80, 'pay_x', 'cs_x')).toMatchObject({ ok: false });
    expect(await getVoucherPurchase(p.id)).toMatchObject({ status: 'pending', activationCodeId: null });
  });

  it('redeems a code bought online, once, with no batch or clinic in the history', async () => {
    const p = await purchase();
    const acc = await account();
    expect(await redeemActivationCode(acc, p.code)).toEqual({ ok: false, reason: 'invalid' }); // not paid: no code row yet
    await pay(p);
    const r = await redeemActivationCode(acc, p.code);
    expect(r).toMatchObject({ ok: true, plan: 'basic', clinicName: ONLINE_SELLER });
    expect(await redeemActivationCode(await account(), p.code)).toEqual({ ok: false, reason: 'used' });

    const history = (await emcrActivationRecord(acc))?.history ?? [];
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ source: 'code', days: 365 });
    expect(history[0]).not.toHaveProperty('batchId');
    expect(history[0]).not.toHaveProperty('tenantId');
  });

  it('a code needs a batch and clinic, or a purchase', async () => {
    await expect(
      db().insert(activationCodes).values({ id: newId(), codeHash: newId(), codeEncrypted: 'x', last4: 'ABCD', status: 'unsold' })
    ).rejects.toThrow();
  });

  it('summarizes and lists purchases for the platform console', async () => {
    const paid = await purchase('ana@example.test');
    const redeemed = await purchase('ben@example.test');
    await purchase('cy@example.test'); // left pending
    await pay(paid, 80, 'pay_ana1');
    await pay(redeemed, 90, 'pay_ben1');
    await redeemActivationCode(await account(), redeemed.code);

    const s = await loadOnlineVoucherSummary();
    expect(s).toMatchObject({ revenue: 170, sold: 2, redeemed: 1, unused: 1, pendingRecent: 1 });
    expect(s.byMonth.at(-1)).toMatchObject({ revenue: 170, sold: 2 });

    expect((await loadOnlinePurchases()).map((r) => r.email)).toEqual(['cy@example.test', 'ben@example.test', 'ana@example.test']);
    expect((await loadOnlinePurchases({ status: 'pending' })).map((r) => r.email)).toEqual(['cy@example.test']);
    expect((await loadOnlinePurchases({ status: 'unused' })).map((r) => r.email)).toEqual(['ana@example.test']);
    const [ben] = await loadOnlinePurchases({ status: 'redeemed' });
    expect(ben).toMatchObject({ email: 'ben@example.test', status: 'redeemed', paidAmount: 90, last4: redeemed.code.slice(-4) });
    expect(ben.redeemedByPhone).toMatch(/^\+63917/);

    expect((await loadOnlinePurchases({ q: 'BE' })).map((r) => r.email)).toEqual(['ben@example.test']);
    expect((await loadOnlinePurchases({ q: 'pay_ana1' })).map((r) => r.email)).toEqual(['ana@example.test']);
    expect((await loadOnlinePurchases({ q: paid.code.slice(-4).toLowerCase() })).map((r) => r.email)).toContain('ana@example.test');
    expect(await loadOnlinePurchases({ q: '%' })).toEqual([]);
  });

  it('cleanup deletes only unpaid checkouts older than the cutoff', async () => {
    const old = await purchase('old@example.test');
    const oldPaid = await purchase('oldpaid@example.test');
    await pay(oldPaid);
    const fresh = await purchase('new@example.test');
    const longAgo = new Date(Date.now() - 40 * DAY);
    await db().update(voucherPurchases).set({ createdAt: longAgo }).where(eq(voucherPurchases.id, old.id));
    await db().update(voucherPurchases).set({ createdAt: longAgo }).where(eq(voucherPurchases.id, oldPaid.id));

    expect(await deleteStalePendingPurchases(new Date(Date.now() - 30 * DAY))).toBe(1);
    expect(await getVoucherPurchase(old.id)).toBeNull();
    expect(await getVoucherPurchase(oldPaid.id)).not.toBeNull();
    expect(await getVoucherPurchase(fresh.id)).not.toBeNull();
  });
});
