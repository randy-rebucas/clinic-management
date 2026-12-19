import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/voucher-purchases', () => ({
  activationCodeStatus: vi.fn(),
  applyPaidVoucherPurchase: vi.fn(),
  createVoucherPurchase: vi.fn(),
  getVoucherPurchase: vi.fn(),
  getVoucherPurchaseByToken: vi.fn(),
  markVoucherEmailed: vi.fn(),
  setVoucherCheckout: vi.fn(),
}));
vi.mock('@/lib/data/emcr-vouchers', () => ({}));
vi.mock('@/lib/emcr/account', () => ({ findAccountForSession: vi.fn() }));
vi.mock('@/lib/email', () => ({ isEmailConfigured: vi.fn(() => true), sendEmail: vi.fn().mockResolvedValue({ success: true }), escapeHtml: (v: unknown) => String(v) }));
vi.mock('@/lib/platform-config', () => ({ getPlatformFees: vi.fn() }));
vi.mock('@/lib/paymongo', () => ({ createCheckoutSession: vi.fn(), isPayMongoConfigured: vi.fn(), paidTotal: vi.fn(), retrieveCheckoutSession: vi.fn() }));

import {
  activationCodeStatus,
  applyPaidVoucherPurchase,
  createVoucherPurchase,
  getVoucherPurchase,
  getVoucherPurchaseByToken,
  markVoucherEmailed,
  setVoucherCheckout,
  type VoucherPurchase,
} from '@/lib/data/voucher-purchases';
import { sendEmail } from '@/lib/email';
import { encryptData } from '@/lib/encryption';
import { getPlatformFees } from '@/lib/platform-config';
import { createCheckoutSession, isPayMongoConfigured, paidTotal, retrieveCheckoutSession } from '@/lib/paymongo';
import { hashActivationCode } from '@/lib/emcr/activation';
import { applyVoucherPurchasePayment, readVoucherPurchase, startVoucherPurchase } from '@/lib/emcr/voucher-purchase';

const PURCHASE = '507f1f77bcf86cd799439055';
const CODE_ID = '507f1f77bcf86cd799439066';
const CODE = 'ABCDEFGHJKMN';
const TOKEN = 'tok_abcdefghijklmnopqrstuvwxyz';
const meta = { purpose: 'emcr-voucher', purchaseId: PURCHASE };

const pending = (over: Partial<VoucherPurchase> = {}): VoucherPurchase =>
  ({
    id: PURCHASE,
    token: TOKEN,
    email: 'buyer@example.com',
    amount: 80,
    days: 365,
    status: 'pending',
    checkoutSessionId: 'cs_1',
    codeEncrypted: encryptData(CODE),
    paidAmount: null,
    paidAt: null,
    paymentId: null,
    activationCodeId: null,
    emailedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  }) as VoucherPurchase;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('applyVoucherPurchasePayment', () => {
  it('writes the code, marks the purchase paid and emails the code', async () => {
    vi.mocked(getVoucherPurchase).mockResolvedValue(pending());
    vi.mocked(applyPaidVoucherPurchase).mockResolvedValue({ ok: true, applied: true, purchase: pending({ status: 'paid', activationCodeId: CODE_ID }) });

    const r = await applyVoucherPurchasePayment(meta, 80, 'pay_1', 'cs_1');

    expect(r).toEqual({ ok: true, applied: true });
    expect(applyPaidVoucherPurchase).toHaveBeenCalledWith(PURCHASE, {
      paid: 80,
      paymentId: 'pay_1',
      checkoutSessionId: 'cs_1',
      codeHash: hashActivationCode(CODE),
      last4: 'JKMN',
    });
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'buyer@example.com', text: expect.stringContaining('ABCD-EFGH-JKMN') }));
    expect(markVoucherEmailed).toHaveBeenCalledWith(PURCHASE);
  });

  it('does nothing for a purchase already paid', async () => {
    vi.mocked(getVoucherPurchase).mockResolvedValue(pending({ status: 'paid' }));
    expect(await applyVoucherPurchasePayment(meta, 80, 'pay_1', 'cs_1')).toEqual({ ok: true, applied: false });
    expect(applyPaidVoucherPurchase).not.toHaveBeenCalled();
  });

  it('a second delivery racing the first sends no second email', async () => {
    vi.mocked(getVoucherPurchase).mockResolvedValue(pending());
    vi.mocked(applyPaidVoucherPurchase).mockResolvedValue({ ok: true, applied: false, purchase: pending({ status: 'paid' }) });
    expect(await applyVoucherPurchasePayment(meta, 80, 'pay_1', 'cs_1')).toEqual({ ok: true, applied: false });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('passes on a refusal from the data layer as a final error', async () => {
    vi.mocked(getVoucherPurchase).mockResolvedValue(pending());
    for (const error of ['underpaid', 'other_checkout', 'code_collision'] as const) {
      vi.mocked(applyPaidVoucherPurchase).mockResolvedValue({ ok: false, error });
      expect(await applyVoucherPurchasePayment(meta, 50, 'pay_1', 'cs_x')).toMatchObject({ ok: false, retry: false });
    }
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('refuses metadata without a purchase, or an unknown one', async () => {
    expect(await applyVoucherPurchasePayment({ purpose: 'emcr-voucher' }, 80, 'pay_1', 'cs_1')).toMatchObject({ ok: false });
    vi.mocked(getVoucherPurchase).mockResolvedValue(null);
    expect(await applyVoucherPurchasePayment(meta, 80, 'pay_1', 'cs_1')).toMatchObject({ ok: false, error: expect.stringContaining('not found') });
    expect(applyPaidVoucherPurchase).not.toHaveBeenCalled();
  });
});

describe('startVoucherPurchase', () => {
  it('refuses when PayMongo is not set up or the price is below the minimum charge', async () => {
    vi.mocked(isPayMongoConfigured).mockResolvedValue(false);
    expect(await startVoucherPurchase('a@b.co', 'https://x.test')).toMatchObject({ ok: false, status: 503 });
    vi.mocked(isPayMongoConfigured).mockResolvedValue(true);
    vi.mocked(getPlatformFees).mockResolvedValue({ voucherFaceValue: 10 } as any);
    expect(await startVoucherPurchase('a@b.co', 'https://x.test')).toMatchObject({ ok: false, status: 503 });
    expect(createVoucherPurchase).not.toHaveBeenCalled();
  });

  it('records the purchase, starts a checkout for it and keeps the checkout id', async () => {
    vi.mocked(isPayMongoConfigured).mockResolvedValue(true);
    vi.mocked(getPlatformFees).mockResolvedValue({ voucherFaceValue: 80 } as any);
    vi.mocked(createVoucherPurchase).mockResolvedValue(pending());
    vi.mocked(createCheckoutSession).mockResolvedValue({ id: 'cs_9', checkoutUrl: 'https://pay.test/cs_9' } as any);

    expect(await startVoucherPurchase('a@b.co', 'https://x.test/')).toEqual({ ok: true, checkoutUrl: 'https://pay.test/cs_9' });
    expect(createVoucherPurchase).toHaveBeenCalledWith(expect.objectContaining({ email: 'a@b.co', amount: 80, days: 365 }));
    expect(createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 80,
        metadata: { purpose: 'emcr-voucher', purchaseId: PURCHASE, amount: '80' },
        cancelUrl: 'https://x.test/voucher?cancelled=1',
      })
    );
    expect(setVoucherCheckout).toHaveBeenCalledWith(PURCHASE, 'cs_9');
  });
});

describe('readVoucherPurchase', () => {
  it('is missing for a malformed or unknown token', async () => {
    expect(await readVoucherPurchase('short')).toEqual({ state: 'missing' });
    vi.mocked(getVoucherPurchaseByToken).mockResolvedValue(null);
    expect(await readVoucherPurchase(TOKEN)).toEqual({ state: 'missing' });
  });

  it('applies a payment PayMongo already has, then shows the code', async () => {
    vi.mocked(getVoucherPurchaseByToken)
      .mockResolvedValueOnce(pending())
      .mockResolvedValueOnce(pending({ status: 'paid', activationCodeId: CODE_ID }));
    vi.mocked(retrieveCheckoutSession).mockResolvedValue({ id: 'cs_1', status: 'active', payments: [{ id: 'pay_1', status: 'paid' }], metadata: meta } as any);
    vi.mocked(paidTotal).mockReturnValue(80);
    vi.mocked(getVoucherPurchase).mockResolvedValue(pending());
    vi.mocked(applyPaidVoucherPurchase).mockResolvedValue({ ok: true, applied: true, purchase: pending({ status: 'paid' }) });
    vi.mocked(activationCodeStatus).mockResolvedValue('unsold');

    expect(await readVoucherPurchase(TOKEN)).toEqual({ state: 'paid', code: 'ABCD-EFGH-JKMN', redeemed: false, email: 'buyer@example.com', days: 365 });
    expect(activationCodeStatus).toHaveBeenCalledWith(CODE_ID);
  });

  it('stays pending while PayMongo has no payment', async () => {
    vi.mocked(getVoucherPurchaseByToken).mockResolvedValue(pending());
    vi.mocked(retrieveCheckoutSession).mockResolvedValue({ id: 'cs_1', status: 'active', payments: [], metadata: meta } as any);
    vi.mocked(paidTotal).mockReturnValue(0);
    expect(await readVoucherPurchase(TOKEN)).toEqual({ state: 'pending' });
    expect(applyPaidVoucherPurchase).not.toHaveBeenCalled();
  });
});
