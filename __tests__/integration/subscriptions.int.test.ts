import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {
    throw new Error('outside a request');
  },
}));
vi.mock('@/lib/email', () => ({ sendEmail: vi.fn(async () => ({ success: true })), escapeHtml: (v: unknown) => String(v) }));
vi.mock('@/lib/pdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pdf')>()),
  htmlToPdf: vi.fn(async () => new Uint8Array([1])),
}));
vi.mock('@/lib/notify', () => ({ notifyStaff: vi.fn(async () => ({ recipients: 1, batchId: 'b' })) }));
vi.mock('@/lib/rep-notify', () => ({ notifyRep: vi.fn(async () => undefined) }));
vi.mock('@/lib/paymongo', () => ({ createCheckoutSession: vi.fn(), isPayMongoConfigured: vi.fn(async () => true) }));
const issuerHolder = vi.hoisted(() => ({ value: null as null | Record<string, unknown> }));
vi.mock('@/lib/platform-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform-config')>()),
  getBillingIssuer: vi.fn(async () => issuerHolder.value),
}));

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  clinicSponsorshipPayments,
  clinicSponsorships,
  counters,
  medicalRepresentatives,
  platformInvoices,
  repTenants,
  roles,
  subscriptionOrders,
  tenantPayments,
  tenants,
  users,
} from '@/lib/db/schema';
import { activateSubscriptionFromOrder, checkSubscriptionStatus, reverseSubscriptionPayment } from '@/lib/subscription';
import { cancelSubscriptionInvoice, issueHeldInvoices, issueSubscriptionInvoice, renderPlatformInvoice } from '@/lib/platform-invoice';
import {
  addTrialWarningsSent,
  clinicDirectoryPage,
  createSubscriptionOrder,
  findActiveClinicAdmin,
  getTenantSubscription,
  publicSubscribedClinics,
  trialsEndingBetween,
  unfinishedOrders,
} from '@/lib/data/subscriptions';
import { readPlatformSetting, savePlatformSetting, spendPlatformNonce } from '@/lib/data/platform-settings';
import {
  applySponsorshipPayment,
  createSponsorshipCheckout,
  endSponsorship,
  loadClinicSponsorship,
  requestSponsorship,
  respondToSponsorship,
  sendSponsorshipRenewalReminders,
  sponsorableClinics,
} from '@/lib/clinic-sponsorship';
import { createCheckoutSession } from '@/lib/paymongo';
import { sendEmail } from '@/lib/email';
import { notifyRep } from '@/lib/rep-notify';
import { resetDb } from './db';

const db = () => getDb();
const DAY = 86_400_000;

const issuer = {
  sellerName: 'DevCom Digital',
  tradeName: '',
  tin: '123-456-789',
  branchCode: '00000',
  address: 'Cebu City',
  vatRegime: 'non_vat' as const,
  vatRate: 12,
  permitNumber: 'ATP-1',
  permitIssuedOn: '',
  serialPrefix: 'MCS',
  serialStart: 1,
  serialEnd: 2,
  footerNote: '',
};

async function tenant(subdomain: string, sub: Partial<typeof tenants.$inferInsert> = {}) {
  const id = newId();
  await db()
    .insert(tenants)
    .values({ id, name: `${subdomain} clinic`, subdomain, email: `${subdomain}@clinic.ph`, subscriptionPlan: 'trial', ...sub });
  return id;
}

async function staff(tenantId: string, roleName: 'admin' | 'doctor' = 'admin', status: 'active' | 'inactive' = 'active') {
  let [role] = await db().select().from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, roleName)));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: roleName, displayName: roleName, tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name: roleName, email: `${id}@x.dev`, password: 'x', status });
  return id;
}

async function rep(linkedTo: string[], over: Partial<typeof medicalRepresentatives.$inferInsert> = {}) {
  let [role] = await db().select().from(roles).where(and(isNull(roles.tenantId), eq(roles.name, 'medical-representative')));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: 'medical-representative', displayName: 'Rep' }).returning();
  const userId = newId();
  const repId = newId();
  await db().insert(medicalRepresentatives).values({
    id: repId,
    firstName: 'Ana',
    lastName: 'Cruz',
    email: `${repId}@pharma.ph`,
    phone: '09170000000',
    company: 'Pharma Co',
    status: 'active',
    isActivated: true,
    ...over,
  });
  await db().insert(users).values({ id: userId, roleId: role.id, name: 'Ana Cruz', email: `${repId}@pharma.ph`, password: 'x', medicalRepresentativeProfileId: repId });
  await db().update(medicalRepresentatives).set({ userId }).where(eq(medicalRepresentatives.id, repId));
  if (linkedTo.length) await db().insert(repTenants).values(linkedTo.map((tenantId) => ({ repId, tenantId })));
  return { repId, userId };
}

async function order(tenantId: string, orderId: string, over: Partial<Parameters<typeof createSubscriptionOrder>[0]> = {}) {
  await createSubscriptionOrder({ orderId, tenantId, plan: 'professional', billingCycle: 'monthly', amount: 2500, currency: 'PHP', gatewayId: `cs_${orderId}`, ...over });
}

const paymentsOf = (tenantId: string) => db().select().from(tenantPayments).where(eq(tenantPayments.tenantId, tenantId)).orderBy(tenantPayments.position);
const tenantRow = async (id: string) => (await db().select().from(tenants).where(eq(tenants.id, id)))[0];

let T: string;

beforeEach(async () => {
  await resetDb();
  vi.mocked(sendEmail).mockClear();
  vi.mocked(notifyRep).mockClear();
  issuerHolder.value = issuer;
  T = await tenant('sunrise', { subscriptionStatus: 'active', subscriptionExpiresAt: new Date(Date.now() + 5 * DAY) });
});
afterAll(closeDb);

describe('activating a paid order', () => {
  it('extends the plan from its current end, once per order, and records the payment', async () => {
    const end = (await tenantRow(T)).subscriptionExpiresAt!;
    await order(T, 'pm_a');
    const first = await activateSubscriptionFromOrder('pm_a', { transactionId: 'pay_a', amount: 2500, currency: 'PHP' });
    expect(first).toMatchObject({ ok: true, alreadyApplied: false, subscription: { plan: 'professional', status: 'active', lastOrderId: 'pm_a' } });
    // A trial isn't paid time: the month runs from now, not from the trial's end.
    const row = await tenantRow(T);
    expect(row.subscriptionExpiresAt!.getTime()).toBeGreaterThan(end.getTime());
    expect(row.subscriptionPaypalOrderId).toBe('pm_a');

    const again = await activateSubscriptionFromOrder('pm_a', { transactionId: 'pay_a', amount: 2500, currency: 'PHP' });
    expect(again).toMatchObject({ ok: true, alreadyApplied: true });
    expect((await tenantRow(T)).subscriptionExpiresAt).toEqual(row.subscriptionExpiresAt);
    const payments = await paymentsOf(T);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ orderId: 'pm_a', transactionId: 'pay_a', amount: 2500, status: 'completed', position: 0 });
    const [o] = await db().select().from(subscriptionOrders).where(eq(subscriptionOrders.orderId, 'pm_a'));
    expect(o.status).toBe('completed');
  });

  it('the return page and the webhook at once apply it once', async () => {
    await order(T, 'pm_b');
    const both = await Promise.all([
      activateSubscriptionFromOrder('pm_b', { transactionId: 'pay_b', amount: 2500 }),
      activateSubscriptionFromOrder('pm_b', { transactionId: 'pay_b', amount: 2500 }),
    ]);
    expect(both.map((r) => r.ok && r.alreadyApplied).sort()).toEqual([false, true]);
    expect(await paymentsOf(T)).toHaveLength(1);
  });

  it('a second paid month stacks on the first', async () => {
    await order(T, 'pm_1');
    await order(T, 'pm_2');
    await activateSubscriptionFromOrder('pm_1', { amount: 2500 });
    const once = (await tenantRow(T)).subscriptionExpiresAt!;
    await activateSubscriptionFromOrder('pm_2', { amount: 2500 });
    const twice = (await tenantRow(T)).subscriptionExpiresAt!;
    expect(Math.round((twice.getTime() - once.getTime()) / DAY)).toBeGreaterThanOrEqual(28);
    expect((await paymentsOf(T)).map((p) => p.position)).toEqual([0, 1]);
  });

  it('refuses an underpaid or wrong-currency capture, and an unknown order', async () => {
    await order(T, 'pm_c');
    expect(await activateSubscriptionFromOrder('pm_c', { amount: 100 })).toMatchObject({ ok: false, status: 400 });
    expect(await activateSubscriptionFromOrder('pm_c', { amount: 2500, currency: 'USD' })).toMatchObject({ ok: false, status: 400 });
    expect(await activateSubscriptionFromOrder('pm_none', { amount: 2500 })).toMatchObject({ ok: false, status: 404 });
    expect(await paymentsOf(T)).toHaveLength(0);
  });

  it('reads the status the way the app checks it', async () => {
    expect(await checkSubscriptionStatus(T)).toMatchObject({ isActive: true, isExpired: false, isTrial: true, plan: 'trial' });
    await db().update(tenants).set({ subscriptionExpiresAt: new Date(Date.now() - DAY) }).where(eq(tenants.id, T));
    expect(await checkSubscriptionStatus(T)).toMatchObject({ isActive: false, isExpired: true });
    const none = await tenant('blank', { subscriptionPlan: null, subscriptionStatus: null });
    expect((await getTenantSubscription(none)).subscription).toBeUndefined();
    expect(await checkSubscriptionStatus(none)).toMatchObject({ isActive: false, isExpired: true, plan: null });
    const lifetime = await tenant('forever', { subscriptionPlan: 'lifetime', subscriptionExpiresAt: null });
    expect(await checkSubscriptionStatus(lifetime)).toMatchObject({ isActive: true, isExpired: false });
  });
});

describe('refunds and chargebacks', () => {
  async function paid(orderId: string, over: Partial<typeof tenantPayments.$inferInsert> = {}, end = new Date(Date.now() + 20 * DAY)) {
    const position = (await paymentsOf(T)).length;
    await db().insert(tenantPayments).values({
      id: newId(),
      tenantId: T,
      position,
      transactionId: `CAP-${orderId}`,
      orderId,
      amount: 100,
      plan: 'professional',
      billingCycle: 'monthly',
      status: 'completed',
      ...over,
    });
    await db()
      .update(tenants)
      .set({ subscriptionPlan: 'professional', subscriptionExpiresAt: end, subscriptionStatus: 'active' })
      .where(eq(tenants.id, T));
  }
  const current = (orderId: string) => db().update(tenants).set({ subscriptionLastOrderId: orderId }).where(eq(tenants.id, T));

  it('a chargeback takes the period back and cancels when nothing paid is left', async () => {
    await paid('O2');
    await current('O2');
    expect(await reverseSubscriptionPayment({ transactionId: 'CAP-O2' }, 'full')).toMatchObject({ reversed: true, tenantId: T });
    expect((await paymentsOf(T))[0].status).toBe('refunded');
    expect((await tenantRow(T)).subscriptionStatus).toBe('cancelled');
  });

  it('an earlier stacked payment comes off the end and the plan stays active', async () => {
    const end = new Date(Date.now() + 400 * DAY);
    await paid('O1', { billingCycle: 'yearly', amount: 1000 }, end);
    await current('OX');
    await reverseSubscriptionPayment({ transactionId: 'CAP-O1' }, 1000);
    const row = await tenantRow(T);
    expect(row.subscriptionStatus).toBe('active');
    expect(Math.round((row.subscriptionExpiresAt!.getTime() - end.getTime()) / DAY)).toBeLessThan(-360);
  });

  it('a partial refund or a second notice changes nothing', async () => {
    await paid('O3');
    expect((await reverseSubscriptionPayment({ transactionId: 'CAP-O3' }, 40)).reversed).toBe(false);
    expect((await reverseSubscriptionPayment({ transactionId: 'CAP-O3' }, 'full')).reversed).toBe(true);
    const after = (await tenantRow(T)).subscriptionExpiresAt;
    expect((await reverseSubscriptionPayment({ transactionId: 'CAP-O3' }, 'full')).reversed).toBe(false);
    expect((await tenantRow(T)).subscriptionExpiresAt).toEqual(after);
    expect((await reverseSubscriptionPayment({ transactionId: 'nope' }, 'full')).reversed).toBe(false);
  });

  it('a refunded sponsorship takes back its months, marks the sponsorship, and keeps it within the plan', async () => {
    const { repId, userId } = await rep([T]);
    const end = new Date(Date.now() + 200 * DAY);
    const sponsorPaidThrough = new Date(end.getTime() - 30 * DAY); // the clinic paid its own month after the sponsor
    const sid = newId();
    await db().insert(clinicSponsorships).values({ id: sid, tenantId: T, repId, repUserId: userId, initiatedBy: 'rep', initiatedByUserId: userId, status: 'accepted', paidThrough: sponsorPaidThrough });
    await db().insert(clinicSponsorshipPayments).values({ id: newId(), sponsorshipId: sid, position: 0, orderId: 'OT', paymentId: 'pay_t', months: 3, amount: 7125 });
    await paid('OT', { months: 3, amount: 7125, sponsorshipId: sid }, end);
    await current('OX');

    await reverseSubscriptionPayment({ transactionId: 'CAP-OT' }, 'full');
    const row = await tenantRow(T);
    expect(row.subscriptionStatus).toBe('active');
    const days = Math.round((end.getTime() - row.subscriptionExpiresAt!.getTime()) / DAY);
    expect(days).toBeGreaterThanOrEqual(89);
    expect(days).toBeLessThanOrEqual(92);
    const [s] = await db().select().from(clinicSponsorships).where(eq(clinicSponsorships.id, sid));
    const back = Math.round((sponsorPaidThrough.getTime() - s.paidThrough!.getTime()) / DAY);
    expect(back).toBeGreaterThanOrEqual(89);
    expect(back).toBeLessThanOrEqual(92);
    expect(s.paidThrough!.getTime()).toBeLessThanOrEqual(row.subscriptionExpiresAt!.getTime());
    const [p] = await db().select().from(clinicSponsorshipPayments).where(eq(clinicSponsorshipPayments.sponsorshipId, sid));
    expect(p.refundedAt).toBeInstanceOf(Date);
  });

  it('when a refund cancels the plan, the sponsor comes off it and the sponsorship has no paid time', async () => {
    const { repId, userId } = await rep([T]);
    const sid = newId();
    await db().insert(clinicSponsorships).values({ id: sid, tenantId: T, repId, repUserId: userId, initiatedBy: 'rep', initiatedByUserId: userId, status: 'accepted', paidThrough: new Date(Date.now() + 20 * DAY) });
    await db().insert(clinicSponsorshipPayments).values({ id: newId(), sponsorshipId: sid, position: 0, orderId: 'OU', paymentId: 'pay_u', months: 1, amount: 2500 });
    await paid('OU', { months: 1, amount: 2500, sponsorshipId: sid });
    await db().update(tenants).set({ subscriptionLastOrderId: 'OU', sponsorSponsorshipId: sid, sponsorRepId: repId, sponsorRepName: 'Ana Cruz' }).where(eq(tenants.id, T));

    await reverseSubscriptionPayment({ transactionId: 'CAP-OU' }, 'full');
    const row = await tenantRow(T);
    expect(row.subscriptionStatus).toBe('cancelled');
    expect(row.sponsorSponsorshipId).toBeNull();
    expect(row.sponsorRepName).toBeNull();
    const [s] = await db().select().from(clinicSponsorships).where(eq(clinicSponsorships.id, sid));
    expect(s.paidThrough).toBeNull();
  });
});

describe('subscription sales invoices', () => {
  async function paidOrder(orderId: string, amount = 3999) {
    await order(T, orderId, { amount });
    await activateSubscriptionFromOrder(orderId, { transactionId: `pay_${orderId}`, amount });
  }
  const invoiceOf = async (orderId: string) => (await db().select().from(platformInvoices).where(eq(platformInvoices.orderId, orderId)))[0];
  const counterSeq = async () =>
    (await db().select().from(counters).where(and(isNull(counters.tenantId), eq(counters.key, 'platform-sales-invoice:MCS'))))[0]?.seq ?? 0;

  it('two calls at once issue one invoice with one serial, and email it once', async () => {
    await paidOrder('pm_a');
    const [a, b] = await Promise.all([issueSubscriptionInvoice('pm_a'), issueSubscriptionInvoice('pm_a')]);
    expect([a.status, b.status].sort()).toEqual(['busy', 'issued']);
    expect(await invoiceOf('pm_a')).toMatchObject({ status: 'issued', serialNo: 'MCS-0000001', amount: 3999 });
    expect(await counterSeq()).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(await issueSubscriptionInvoice('pm_a')).toMatchObject({ status: 'issued', fresh: false });
    expect(await counterSeq()).toBe(1);
    expect((await invoiceOf('pm_a')).emailedAt).toBeInstanceOf(Date);
  });

  it('holds the invoice until the issuer is entered, then the daily run issues it', async () => {
    await paidOrder('pm_a');
    issuerHolder.value = null;
    expect(await issueSubscriptionInvoice('pm_a')).toMatchObject({ status: 'held' });
    expect((await invoiceOf('pm_a')).serialNo).toBeNull();
    issuerHolder.value = issuer;
    expect(await issueHeldInvoices()).toEqual({ issued: 1, held: 0 });
    expect((await invoiceOf('pm_a')).status).toBe('issued');
  });

  it('a payment that never got an invoice is picked up by the daily run', async () => {
    await paidOrder('pm_m');
    expect(await invoiceOf('pm_m')).toBeUndefined();
    expect(await issueHeldInvoices()).toEqual({ issued: 1, held: 0 });
  });

  it('holds when the serial range is used up, without using a number', async () => {
    await paidOrder('pm_a');
    await paidOrder('pm_b');
    await paidOrder('pm_c');
    await issueSubscriptionInvoice('pm_a');
    await issueSubscriptionInvoice('pm_b');
    expect(await issueSubscriptionInvoice('pm_c')).toMatchObject({ status: 'held' });
    expect(await counterSeq()).toBe(2);
    expect((await invoiceOf('pm_c')).heldReason).toMatch(/used up/);
    // A new range starts where BIR says.
    issuerHolder.value = { ...issuer, serialStart: 501, serialEnd: 600 };
    await issueSubscriptionInvoice('pm_c');
    expect((await invoiceOf('pm_c')).serialNo).toBe('MCS-0000501');
  });

  it('keeps a snapshot of the seller: later issuer edits never change an issued invoice', async () => {
    await paidOrder('pm_a');
    await issueSubscriptionInvoice('pm_a');
    issuerHolder.value = { ...issuer, sellerName: 'DevCom Digital Inc.', address: 'Manila' };
    await issueSubscriptionInvoice('pm_a');
    const inv = await invoiceOf('pm_a');
    expect(inv.seller).toMatchObject({ sellerName: 'DevCom Digital', address: 'Cebu City' });
    expect(inv.buyer).toMatchObject({ registeredName: 'sunrise clinic', email: 'sunrise@clinic.ph' });
    expect(renderPlatformInvoice({ ...inv, _id: inv.id })).toContain('DevCom Digital</h1>');
  });

  it('a refund cancels the invoice and keeps its serial', async () => {
    await paidOrder('pm_a');
    await issueSubscriptionInvoice('pm_a');
    await cancelSubscriptionInvoice('pm_a', 'Payment refunded');
    expect(await invoiceOf('pm_a')).toMatchObject({ status: 'cancelled', serialNo: 'MCS-0000001', cancelledReason: 'Payment refunded' });
    expect(await issueSubscriptionInvoice('pm_a')).toMatchObject({ status: 'cancelled' });
  });
});

describe('sponsorships', () => {
  let R: { repId: string; userId: string };
  let clinicUser: string;
  beforeEach(async () => {
    R = await rep([T]);
    clinicUser = await staff(T);
    vi.mocked(createCheckoutSession).mockResolvedValue({ id: 'cs_1', checkoutUrl: 'https://pay/cs_1', status: 'active', payments: [], metadata: {} } as any);
  });
  const clinic = () => ({ side: 'clinic' as const, tenantId: T, userId: clinicUser });
  const asRep = () => ({ side: 'rep' as const, userId: R.userId });

  it('a clinic asks a linked, active rep; one open sponsorship per clinic', async () => {
    const r = await requestSponsorship({ tenantId: T, repId: R.repId, by: 'clinic', userId: clinicUser, message: ' please ' });
    expect(r).toMatchObject({ ok: true, data: { status: 'pending', initiatedBy: 'clinic', awaitingYou: false, message: 'please', clinic: { name: 'sunrise clinic' }, rep: { name: 'Ana Cruz', company: 'Pharma Co' } } });
    expect(await requestSponsorship({ tenantId: T, repId: R.repId, by: 'rep', userId: R.userId })).toMatchObject({ ok: false, status: 409, code: 'ALREADY_OPEN' });
    expect(notifyRep).toHaveBeenCalledTimes(1);
  });

  it('refuses a rep who is not linked, inactive, or not the caller', async () => {
    const other = await tenant('other');
    expect(await requestSponsorship({ tenantId: other, repId: R.repId, by: 'rep', userId: R.userId })).toMatchObject({ code: 'NOT_LINKED' });
    const sleepy = await rep([T], { isActivated: false });
    expect(await requestSponsorship({ tenantId: T, repId: sleepy.repId, by: 'clinic', userId: clinicUser })).toMatchObject({ code: 'REP_INACTIVE' });
    expect(await requestSponsorship({ tenantId: T, repId: R.repId, by: 'rep', userId: newId() })).toMatchObject({ status: 403 });
    expect(await db().select().from(clinicSponsorships)).toHaveLength(0);
  });

  it('only the other side answers; ending clears the plan’s sponsor and frees the clinic', async () => {
    const r = await requestSponsorship({ tenantId: T, repId: R.repId, by: 'clinic', userId: clinicUser });
    const id = r.ok ? r.data.id : '';
    expect(await respondToSponsorship(id, clinic(), 'accept')).toMatchObject({ ok: false, status: 409 });
    expect(await respondToSponsorship(id, { side: 'rep', userId: newId() }, 'accept')).toMatchObject({ ok: false, status: 404 });
    expect(await respondToSponsorship(id, asRep(), 'accept')).toMatchObject({ ok: true, data: { status: 'accepted' } });
    expect(await sponsorableClinics(R.userId)).toEqual([]);

    await db().update(tenants).set({ sponsorSponsorshipId: id, sponsorRepId: R.repId, sponsorRepName: 'Ana Cruz' }).where(eq(tenants.id, T));
    expect(await endSponsorship(id, clinic())).toMatchObject({ ok: true, data: { status: 'ended', endedBy: 'clinic' } });
    expect((await tenantRow(T)).sponsorSponsorshipId).toBeNull();
    expect(await endSponsorship(id, clinic())).toMatchObject({ ok: false, code: 'CLOSED' });
    expect(await sponsorableClinics(R.userId)).toEqual([{ id: T, name: 'sunrise clinic' }]);
    const page = await loadClinicSponsorship(T);
    expect(page.current).toBeNull();
    expect(page.history).toHaveLength(1);
    expect(page.reps).toEqual([{ id: R.repId, name: 'Ana Cruz', company: 'Pharma Co' }]);
  });

  it('pays through the subscription path: plan extended, sponsor named, payment recorded once', async () => {
    const r = await requestSponsorship({ tenantId: T, repId: R.repId, by: 'rep', userId: R.userId });
    const id = r.ok ? r.data.id : '';
    expect(await createSponsorshipCheckout(id, R.userId, 3)).toMatchObject({ ok: false, code: 'NOT_ACCEPTED' });
    await respondToSponsorship(id, clinic(), 'accept');
    expect(await createSponsorshipCheckout(id, newId(), 3)).toMatchObject({ status: 404 });
    expect(await createSponsorshipCheckout(id, R.userId, 2)).toMatchObject({ code: 'BAD_TERM' });

    const checkout = await createSponsorshipCheckout(id, R.userId, 6);
    expect(checkout).toMatchObject({ ok: true, data: { checkoutUrl: 'https://pay/cs_1', amount: 13500, months: 6 } });
    const orderId = checkout.ok ? checkout.data.orderId : '';
    const [o] = await db().select().from(subscriptionOrders).where(eq(subscriptionOrders.orderId, orderId));
    expect(o).toMatchObject({ plan: 'professional', months: 6, billingCycle: 'monthly', sponsorshipId: id, amount: 13500, status: 'pending' });
    // A sponsor's checkout isn't the clinic's to finish.
    expect(await unfinishedOrders(T, new Date(0))).toEqual([]);

    const meta = { purpose: 'clinic-sponsorship', orderId, tenantId: T, sponsorshipId: id, repId: R.repId, months: '6', amount: '13500' };
    expect(await applySponsorshipPayment(meta, 13500, 'pay_1', 'cs_1')).toEqual({ ok: true, applied: true });
    expect(await applySponsorshipPayment(meta, 13500, 'pay_1', 'cs_1')).toEqual({ ok: true, applied: false });
    const row = await tenantRow(T);
    expect(row).toMatchObject({ subscriptionPlan: 'professional', subscriptionStatus: 'active', sponsorSponsorshipId: id, sponsorRepName: 'Ana Cruz', sponsorCompany: 'Pharma Co' });
    const payments = await db().select().from(clinicSponsorshipPayments).where(eq(clinicSponsorshipPayments.sponsorshipId, id));
    expect(payments).toHaveLength(1);
    const [s] = await db().select().from(clinicSponsorships).where(eq(clinicSponsorships.id, id));
    expect(s.paidThrough).toEqual(row.subscriptionExpiresAt);

    // A lapsed order is rebuilt from the checkout's own details.
    await db().delete(subscriptionOrders);
    const meta2 = { ...meta, orderId: 'pm_lapsed', months: '1', amount: '2500' };
    expect(await applySponsorshipPayment(meta2, 2500, 'pay_2', 'cs_2')).toEqual({ ok: true, applied: true });
    expect(await db().select().from(clinicSponsorshipPayments).where(eq(clinicSponsorshipPayments.sponsorshipId, id))).toHaveLength(2);
    expect(await applySponsorshipPayment({ ...meta, months: '2' }, 1, 'x', 'y')).toMatchObject({ ok: false, retry: false });
  });

  it('reminds the rep once per paid period before it ends', async () => {
    const sid = newId();
    await db().insert(clinicSponsorships).values({ id: sid, tenantId: T, repId: R.repId, repUserId: R.userId, initiatedBy: 'rep', initiatedByUserId: R.userId, status: 'accepted', paidThrough: new Date(Date.now() + 3 * DAY) });
    expect(await sendSponsorshipRenewalReminders()).toBe(1);
    expect(await sendSponsorshipRenewalReminders()).toBe(0);
    await db().update(clinicSponsorships).set({ paidThrough: new Date(Date.now() + 5 * DAY) }).where(eq(clinicSponsorships.id, sid));
    expect(await sendSponsorshipRenewalReminders()).toBe(1);
  });
});

describe('platform settings, tokens and clinic lists', () => {
  it('saves a section, merging encrypted secrets and removing the ones unset', async () => {
    await savePlatformSetting('paymongo', {}, 'a@devcom.ph', { set: { secretKey: 'enc1', webhookSecret: 'enc2' } });
    await savePlatformSetting('paymongo', { x: 1 }, 'b@devcom.ph', { set: { secretKey: 'enc3' } });
    expect(await readPlatformSetting('paymongo')).toMatchObject({ data: { x: 1 }, secrets: { secretKey: 'enc3', webhookSecret: 'enc2' }, updatedBy: 'b@devcom.ph' });
    await savePlatformSetting('paymongo', {}, 'b@devcom.ph', { unset: ['secretKey', 'webhookSecret'] });
    expect((await readPlatformSetting('paymongo'))?.secrets).toEqual({});
    expect(await readPlatformSetting('fees')).toBeNull();
  });

  it('spends a token id exactly once', async () => {
    const exp = new Date(Date.now() + 60_000);
    expect(await spendPlatformNonce('jti-1', 'view-as', exp)).toBe(true);
    expect(await spendPlatformNonce('jti-1', 'view-as', exp)).toBe(false);
  });

  it('lists only open clinics with a current plan publicly, and searches the directory', async () => {
    await tenant('expired', { subscriptionExpiresAt: new Date(Date.now() - DAY) });
    await tenant('closed', { status: 'suspended', subscriptionExpiresAt: new Date(Date.now() + DAY) });
    await tenant('forever', { subscriptionPlan: 'lifetime', subscriptionExpiresAt: null, address: { city: 'Cebu' } });
    expect((await publicSubscribedClinics()).map((t) => t.subdomain).sort()).toEqual(['forever', 'sunrise']);
    const page = await clinicDirectoryPage({ search: 'FOR', page: 1, limit: 10 });
    expect(page).toMatchObject({ total: 1, rows: [{ subdomain: 'forever', address: { city: 'Cebu' } }] });
    expect((await clinicDirectoryPage({ city: 'ceb', page: 1, limit: 10 })).total).toBe(1);
    expect((await clinicDirectoryPage({ search: '%', page: 1, limit: 10 })).total).toBe(0);
  });

  it('finds the longest-standing active admin to view a clinic as', async () => {
    await staff(T, 'admin', 'inactive');
    const first = await staff(T, 'admin');
    await new Promise((r) => setTimeout(r, 5));
    const second = await staff(T, 'admin');
    const doctor = await staff(T, 'doctor');
    expect((await findActiveClinicAdmin(T))?.id).toBe(first);
    expect((await findActiveClinicAdmin(T, second))?.id).toBe(second);
    expect(await findActiveClinicAdmin(T, doctor)).toBeNull();
  });

  it('warns about a trial once per threshold', async () => {
    const soon = await tenant('soon', { subscriptionExpiresAt: new Date(Date.now() + 2 * DAY) });
    expect((await trialsEndingBetween(new Date(), new Date(Date.now() + 3 * DAY))).map((t) => t.id)).toEqual([soon]);
    await addTrialWarningsSent(soon, [3]);
    await addTrialWarningsSent(soon, [3, 1]);
    expect((await tenantRow(soon)).subscriptionTrialWarningsSent).toEqual([1, 3]);
  });
});
