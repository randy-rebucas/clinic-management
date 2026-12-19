import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/platform-config', () => ({ getPlatformFees: vi.fn(), getPlanPricing: vi.fn() }));
vi.mock('@/lib/paymongo', () => ({ createCheckoutSession: vi.fn(), isPayMongoConfigured: vi.fn() }));
vi.mock('@/lib/data/reps', () => ({
  teamSeats: vi.fn(),
  repSubscriptionState: vi.fn(),
  applyRepPaymentRow: vi.fn(),
  teamSubscriptionState: vi.fn(),
  applyTeamPaymentRow: vi.fn(),
}));

import { applyRepPaymentRow, applyTeamPaymentRow, repSubscriptionState, teamSeats, teamSubscriptionState } from '@/lib/data/reps';
import { getPlatformFees } from '@/lib/platform-config';
import { applyRepSubscriptionPayment, applyTeamPayment, convertRemaining, hasActivePro, repBookingAccess, repPeriodEnd } from '@/lib/rep-billing';

const NOW = new Date('2026-11-01T00:00:00Z');
const REP = '507f1f77bcf86cd7994390aa';
const TEAM = '507f1f77bcf86cd7994390bb';
const fees = (monthly: number, pro = 0) =>
  vi.mocked(getPlatformFees).mockResolvedValue({
    medrepActivationFee: 0,
    medrepMonthlyFee: monthly,
    medrepSeatMonthlyFee: 400,
    medrepProMonthlyFee: pro,
    repAiFreeActions: 20,
    repAiProActions: 300,
    voucherFaceValue: 80,
    voucherWholesalePrice: 60,
  });

describe('repPeriodEnd', () => {
  it('adds a cycle after the later of now and the current end', () => {
    expect(repPeriodEnd(null, 'monthly', NOW).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(repPeriodEnd(new Date('2026-11-15T00:00:00Z'), 'monthly', NOW).toISOString()).toBe('2026-12-15T00:00:00.000Z');
    expect(repPeriodEnd(new Date('2026-10-01T00:00:00Z'), 'yearly', NOW).toISOString()).toBe('2027-11-01T00:00:00.000Z');
  });
});

describe('repBookingAccess', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is free for everyone while the rep fee is 0', async () => {
    fees(0);
    expect(await repBookingAccess({}, NOW)).toEqual({ ok: true, via: 'free' });
  });

  it('uses the rep’s own subscription while it runs', async () => {
    fees(399);
    expect(await repBookingAccess({ subscription: { expiresAt: new Date('2026-11-20') } }, NOW)).toEqual({ ok: true, via: 'individual' });
    expect(await repBookingAccess({ subscription: { expiresAt: new Date('2026-10-20') } }, NOW)).toEqual({ ok: false });
  });

  it('uses the team plan only while the team fits its seats', async () => {
    fees(399);
    vi.mocked(teamSeats).mockResolvedValueOnce({ seats: 3, expiresAt: new Date('2026-12-01'), members: 3 });
    expect(await repBookingAccess({ teamId: TEAM }, NOW)).toEqual({ ok: true, via: 'team' });
    vi.mocked(teamSeats).mockResolvedValueOnce({ seats: 3, expiresAt: new Date('2026-12-01'), members: 4 });
    expect(await repBookingAccess({ teamId: TEAM }, NOW)).toEqual({ ok: false });
  });
});

describe('applying payments', () => {
  beforeEach(() => vi.clearAllMocks());

  it('extends a rep subscription once per payment', async () => {
    vi.mocked(repSubscriptionState).mockResolvedValue({ expiresAt: new Date('2026-11-10T00:00:00Z'), plan: null, paid: false });
    vi.mocked(applyRepPaymentRow).mockResolvedValue(true);
    const r = await applyRepSubscriptionPayment({ repId: REP, billingCycle: 'monthly', amount: '399' }, 399, 'pay_1', NOW);
    expect(r).toEqual({ ok: true, applied: true });
    const [repId, row] = vi.mocked(applyRepPaymentRow).mock.calls[0];
    expect(repId).toBe(REP);
    expect(row.expiresAt.toISOString()).toBe('2026-12-10T00:00:00.000Z');
    expect(row).toMatchObject({ paymentId: 'pay_1', amount: 399, billingCycle: 'monthly', plan: 'standard' });

    vi.mocked(repSubscriptionState).mockResolvedValue({ expiresAt: null, plan: null, paid: true });
    expect(await applyRepSubscriptionPayment({ repId: REP, amount: '399' }, 399, 'pay_1', NOW)).toEqual({ ok: true, applied: false });
  });

  it('refuses an underpaid checkout', async () => {
    const r = await applyRepSubscriptionPayment({ repId: REP, amount: '399' }, 100, 'pay_2', NOW);
    expect(r.ok).toBe(false);
    expect(applyRepPaymentRow).not.toHaveBeenCalled();
  });

  it('sets the team’s seats from the payment', async () => {
    vi.mocked(teamSubscriptionState).mockResolvedValue({ expiresAt: null, paid: false });
    vi.mocked(applyTeamPaymentRow).mockResolvedValue(true);
    expect(await applyTeamPayment({ teamId: TEAM, seats: '5', billingCycle: 'yearly', amount: '20000' }, 20000, 'pay_3', NOW)).toEqual({ ok: true, applied: true });
    const [, row] = vi.mocked(applyTeamPaymentRow).mock.calls[0];
    expect(row.seats).toBe(5);
    expect(row.expiresAt.toISOString()).toBe('2027-11-01T00:00:00.000Z');
  });
});

const DAY = 24 * 60 * 60 * 1000;

describe('Pro plan', () => {
  beforeEach(() => vi.clearAllMocks());

  it('converts time left at the two monthly prices', () => {
    expect(convertRemaining(16 * DAY, 500, 800)).toBe(10 * DAY);
    expect(convertRemaining(10 * DAY, 800, 500)).toBe(16 * DAY);
    expect(convertRemaining(10 * DAY, 0, 800)).toBe(0); // free time has no value to carry
    expect(convertRemaining(-DAY, 500, 800)).toBe(0);
  });

  it('is active only on a running Pro plan', () => {
    expect(hasActivePro({ subscription: { plan: 'pro', expiresAt: new Date('2026-11-20') } }, NOW)).toBe(true);
    expect(hasActivePro({ subscription: { plan: 'pro', expiresAt: new Date('2026-10-20') } }, NOW)).toBe(false);
    expect(hasActivePro({ subscription: { plan: 'standard', expiresAt: new Date('2026-11-20') } }, NOW)).toBe(false);
    expect(hasActivePro({}, NOW)).toBe(false);
  });

  it('upgrading converts the standard time left, then adds the Pro month', async () => {
    fees(500, 800);
    // 16 days of standard left → 10 days of Pro, then one month.
    vi.mocked(repSubscriptionState).mockResolvedValue({ plan: 'standard', expiresAt: new Date('2026-11-17T00:00:00Z'), paid: false });
    vi.mocked(applyRepPaymentRow).mockResolvedValue(true);
    await applyRepSubscriptionPayment({ repId: REP, billingCycle: 'monthly', plan: 'pro', amount: '800' }, 800, 'pay_pro', NOW);
    const [, row] = vi.mocked(applyRepPaymentRow).mock.calls[0];
    expect(row.plan).toBe('pro');
    expect(row.expiresAt.toISOString()).toBe('2026-12-11T00:00:00.000Z');
  });

  it('renewing the same plan just extends it, without reading prices', async () => {
    vi.mocked(repSubscriptionState).mockResolvedValue({ plan: 'pro', expiresAt: new Date('2026-11-10T00:00:00Z'), paid: false });
    vi.mocked(applyRepPaymentRow).mockResolvedValue(true);
    await applyRepSubscriptionPayment({ repId: REP, billingCycle: 'monthly', plan: 'pro', amount: '800' }, 800, 'pay_pro2', NOW);
    const [, row] = vi.mocked(applyRepPaymentRow).mock.calls[0];
    expect(row.expiresAt.toISOString()).toBe('2026-12-10T00:00:00.000Z');
    expect(getPlatformFees).not.toHaveBeenCalled();
  });

  it('a payment without a plan is standard (checkouts made before Pro)', async () => {
    vi.mocked(repSubscriptionState).mockResolvedValue({ plan: null, expiresAt: null, paid: false });
    vi.mocked(applyRepPaymentRow).mockResolvedValue(true);
    await applyRepSubscriptionPayment({ repId: REP, billingCycle: 'monthly', amount: '500' }, 500, 'pay_old', NOW);
    const [, row] = vi.mocked(applyRepPaymentRow).mock.calls[0];
    expect(row.plan).toBe('standard');
  });
});
