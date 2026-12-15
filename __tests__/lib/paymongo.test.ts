import { describe, it, expect, beforeEach, vi } from 'vitest';
import { newId } from '@/lib/db/ids';
import { createHmac } from 'crypto';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/subscriptions', () => ({ ensureSubscriptionOrder: vi.fn() }));
vi.mock('@/lib/data/reps', () => ({ activateRepPayment: vi.fn() }));
vi.mock('@/lib/medrep-invite', () => ({ sendDeferredRepInvite: vi.fn(async () => undefined) }));
vi.mock('@/lib/subscription', () => ({ activateSubscriptionFromOrder: vi.fn() }));
vi.mock('@/lib/clinic-sponsorship', () => ({ applySponsorshipPayment: vi.fn() }));

import { activateRepPayment } from '@/lib/data/reps';
import { ensureSubscriptionOrder } from '@/lib/data/subscriptions';
import { activateSubscriptionFromOrder } from '@/lib/subscription';
import { applySponsorshipPayment } from '@/lib/clinic-sponsorship';
import { checkoutMethods, createCheckoutSession, verifyPaymongoSignature, type CheckoutPurpose, type CheckoutSession } from '@/lib/paymongo';
import { applyPaidCheckout } from '@/lib/paymongo-apply';

const SECRET = 'whsk_test_secret';
const NOW = 1_760_000_000_000;
const sign = (t: number, body: string) => createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');

describe('verifyPaymongoSignature', () => {
  const body = '{"data":{"id":"evt_1"}}';
  const t = Math.floor(NOW / 1000);

  it('accepts the test signature for a test event and the live one for a live event', () => {
    expect(verifyPaymongoSignature(`t=${t},te=${sign(t, body)},li=`, body, SECRET, false, NOW)).toBe(true);
    expect(verifyPaymongoSignature(`t=${t},te=,li=${sign(t, body)}`, body, SECRET, true, NOW)).toBe(true);
  });
  it('refuses a test signature on a live event', () => {
    expect(verifyPaymongoSignature(`t=${t},te=${sign(t, body)},li=`, body, SECRET, true, NOW)).toBe(false);
  });
  it('refuses a changed body, a wrong secret, a missing header and an old timestamp', () => {
    expect(verifyPaymongoSignature(`t=${t},te=${sign(t, body)}`, body + ' ', SECRET, false, NOW)).toBe(false);
    expect(verifyPaymongoSignature(`t=${t},te=${sign(t, body)}`, body, 'other', false, NOW)).toBe(false);
    expect(verifyPaymongoSignature(null, body, SECRET, false, NOW)).toBe(false);
    const old = t - 3600;
    expect(verifyPaymongoSignature(`t=${old},te=${sign(old, body)}`, body, SECRET, false, NOW)).toBe(false);
  });
});

const TENANT = '507f1f77bcf86cd799439011';
const session = (metadata: Record<string, string>, amount = 1499): CheckoutSession => ({
  id: 'cs_abc',
  checkoutUrl: 'https://checkout.paymongo.com/cs_abc',
  status: 'active',
  payments: [{ id: 'pay_1', amount, status: 'paid', method: 'gcash' }],
  metadata,
});

describe('applyPaidCheckout', () => {
  beforeEach(() => vi.clearAllMocks());

  it('activates the subscription, rebuilding a lapsed order from the checkout', async () => {
    vi.mocked(activateSubscriptionFromOrder).mockResolvedValue({ ok: true, alreadyApplied: false, subscription: {} });
    const r = await applyPaidCheckout(session({ purpose: 'subscription', orderId: 'pm_x', tenantId: TENANT, plan: 'basic', billingCycle: 'monthly', amount: '1499' }));
    expect(r).toEqual({ ok: true, applied: true });
    expect(ensureSubscriptionOrder).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'pm_x', plan: 'basic', currency: 'PHP' }));
    expect(activateSubscriptionFromOrder).toHaveBeenCalledWith('pm_x', { transactionId: 'pay_1', amount: 1499, currency: 'PHP' });
  });

  it('no longer applies old invoice checkouts paid into the platform account', async () => {
    const invoiceId = String(newId());
    const r = await applyPaidCheckout(session({ purpose: 'invoice', tenantId: TENANT, invoiceId }, 850));
    expect(r).toMatchObject({ ok: false, retry: false });
  });

  it('activates a medical rep only when the full fee was paid', async () => {
    const repId = String(newId());
    vi.mocked(activateRepPayment).mockResolvedValue(true);
    expect(await applyPaidCheckout(session({ purpose: 'medrep', repId, amount: '1000' }, 500))).toMatchObject({ ok: false });
    expect(activateRepPayment).not.toHaveBeenCalled();
    expect(await applyPaidCheckout(session({ purpose: 'medrep', repId, amount: '1000' }, 1000))).toEqual({ ok: true, applied: true });
  });

  it('hands a rep sponsorship to its own apply, with the payment and session ids', async () => {
    vi.mocked(applySponsorshipPayment).mockResolvedValue({ ok: true, applied: true });
    const meta = { purpose: 'clinic-sponsorship', orderId: 'pm_s', tenantId: TENANT, sponsorshipId: TENANT, repId: TENANT, months: '3', amount: '7125' };
    expect(await applyPaidCheckout(session(meta, 7125))).toEqual({ ok: true, applied: true });
    expect(vi.mocked(applySponsorshipPayment).mock.calls[0].slice(0, 3)).toEqual([expect.objectContaining({ months: '3' }), 7125, 'pay_1']);
    vi.mocked(applySponsorshipPayment).mockResolvedValue({ ok: false, retry: true, error: 'busy' });
    expect(await applyPaidCheckout(session(meta, 7125))).toEqual({ ok: false, retry: true, error: 'busy' });
  });

  it('does nothing for an unpaid checkout', async () => {
    const r = await applyPaidCheckout({ ...session({ purpose: 'subscription' }), payments: [] });
    expect(r).toMatchObject({ ok: true, applied: false });
    expect(activateSubscriptionFromOrder).not.toHaveBeenCalled();
  });
});

describe('checkout payment methods', () => {
  it.each<CheckoutPurpose>(['medrep', 'medrep-subscription', 'medrep-team', 'clinic-sponsorship'])('medical reps pay by card only (%s)', async (purpose) => {
    expect(checkoutMethods(purpose)).toEqual(['card']);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { id: 'cs_1', attributes: { checkout_url: 'https://pm/x' } } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await createCheckoutSession(
        { name: 'x', amount: 100, description: 'x', referenceNumber: 'R', successUrl: 'https://a/s', cancelUrl: 'https://a/c', metadata: { purpose } },
        'sk_test_x'
      );
      const body = JSON.parse((fetchMock.mock.calls[0] as any[])[1].body);
      expect(body.data.attributes.payment_method_types).toEqual(['card']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each<CheckoutPurpose>(['subscription', 'invoice'])('clinics and patients keep e-wallets and QR Ph (%s)', (purpose) => {
    expect(checkoutMethods(purpose)).toEqual(expect.arrayContaining(['gcash', 'paymaya', 'card', 'qrph']));
  });
});
