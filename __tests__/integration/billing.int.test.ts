import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';

vi.mock('@/lib/webhook-events', () => ({ onInvoicePaid: vi.fn(async () => {}) }));

const retrieveCheckout = vi.fn();
vi.mock('@/lib/payments/registry', () => ({ adapterFor: () => ({ retrieveCheckout }) }));
vi.mock('@/lib/payments/accounts', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/accounts')>()),
  loadCredentials: vi.fn(async () => ({ secretKey: 'sk_test' })),
}));
vi.mock('@/lib/api/tenant-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(),
}));
vi.mock('@/app/lib/auth-helpers', async (orig) => ({ ...(await orig<typeof import('@/app/lib/auth-helpers')>()), requirePermission: vi.fn(async () => null) }));
vi.mock('@/lib/audit', () => ({ createAuditLog: vi.fn() }));

import { NextRequest } from 'next/server';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { counters, invoicePayLinks, invoicePayments, invoices, patients, patientTenants, roles, tenants, users } from '@/lib/db/schema';
import {
  addInvoicePayments,
  addPayLink,
  addPaymentClaim,
  createInvoice,
  createVisitInvoiceOnce,
  decidePaymentClaim,
  getInvoice,
  getPayInvoice,
  invoiceForCheckout,
  markPaymentRefunded,
  nextInvoiceNumber,
  openBalanceOf,
  paymentReferenceExists,
  serviceUsage,
  updateInvoice,
} from '@/lib/data/invoices';
import { accountByWebhookToken, deleteAccount, getAccount, listAccountRows, newAccount, payableAccounts, saveAccount } from '@/lib/data/payment-accounts';
import { createHmo } from '@/lib/data/payers';
import { claimHold, claimInvoiceStates, closeBatch, createBatch, getBatch, recordRemittance, submitBatch } from '@/lib/data/hmo-claims';
import { highestIssuedByPrefix, issueBirSerial } from '@/lib/bir-issue';
import { birSettingsOf } from '@/lib/bir';
import { createVisit } from '@/lib/data/visits';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { applyAccountEvent } from '@/lib/payments/invoice-pay';
import { PUT as updatePhilhealthClaim } from '@/app/api/philhealth/claims/[id]/route';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[]) {
  const id = newId();
  await db()
    .insert(patients)
    .values({ id, firstName: 'Ana', lastName: 'Reyes', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', phone: '09171234567', email: 'ana@example.com' });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

const roleOf = new Map<string, string>();
async function user(tenantId: string) {
  let roleId = roleOf.get(tenantId);
  if (!roleId) {
    roleId = newId();
    await db().insert(roles).values({ id: roleId, name: 'receptionist', displayName: 'Receptionist', tenantId });
    roleOf.set(tenantId, roleId);
  }
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId, name: 'Cashier', email: `${id}@x.dev`, password: 'x' });
  return id;
}

let T: string;
let P: string;

async function bill(total: number, extra: Parameters<typeof createInvoice>[2] extends infer F ? Partial<F> : never = {}) {
  return createInvoice(T, 'INV', {
    patient: P,
    items: [{ description: 'Consultation', code: 'CONSULT', category: 'consultation', quantity: 1, unitPrice: total, total }],
    subtotal: total,
    total,
    outstandingBalance: total,
    status: 'unpaid',
    ...extra,
  });
}

beforeEach(async () => {
  roleOf.clear();
  await resetDb();
  T = await tenant('sunrise');
  P = await patient([T]);
});
afterAll(closeDb);

describe('invoices', () => {
  it('numbers invoices from the highest one already made, then keeps counting', async () => {
    await bill(100);
    const first = await nextInvoiceNumber(T, 'INV');
    const second = await nextInvoiceNumber(T, 'INV');
    expect(Number(second.split('-').pop())).toBe(Number(first.split('-').pop()) + 1);
  });

  it('records payments, recomputes the balance and status, and refuses an overpayment', async () => {
    const inv = await bill(1000);
    const part = await addInvoicePayments(T, inv.id, [{ method: 'cash', amount: 400 }]);
    expect(part).toMatchObject({ ok: true, before: 'unpaid', row: { status: 'partial', totalPaid: 400, outstandingBalance: 600 } });

    const over = await addInvoicePayments(T, inv.id, [{ method: 'cash', amount: 600.01 }]);
    expect(over).toMatchObject({ ok: false, status: 400 });

    const rest = await addInvoicePayments(T, inv.id, [{ method: 'gcash', amount: 600, referenceNo: 'G-1' }]);
    expect(rest).toMatchObject({ ok: true, row: { status: 'paid', outstandingBalance: 0 } });

    const doc = await getInvoice(T, inv.id);
    expect(doc!.payments.map((p) => [p.method, p.amount])).toEqual([
      ['cash', 400],
      ['gcash', 600],
    ]);
    expect(await paymentReferenceExists(T, inv.id, 'G-1')).toBe(true);
    expect(await paymentReferenceExists(T, inv.id, 'G-2')).toBe(false);
  });

  it('never overpays when payments race', async () => {
    const inv = await bill(500);
    const results = await Promise.all([1, 2, 3].map(() => addInvoicePayments(T, inv.id, [{ method: 'cash', amount: 300 }])));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const row = (await getInvoice(T, inv.id))!;
    expect(row.totalPaid).toBe(300);
  });

  it('refuses a change made on an old copy', async () => {
    const inv = await bill(100);
    const stale = new Date(inv.updatedAt.getTime() - 1000);
    expect(await updateInvoice(T, inv.id, { total: 120 }, { unchangedSince: stale })).toBeNull();
    expect(await updateInvoice(T, inv.id, { total: 120 }, { unchangedSince: inv.updatedAt })).toMatchObject({ total: 120 });
  });

  it('bills a visit once, however many saves race', async () => {
    const doc = await user(T);
    const visit = await createVisit(T, { patient: P, provider: doc, contentAuthor: doc });
    const made = await Promise.all(
      [1, 2, 3].map(() => createVisitInvoiceOnce(T, 'INV', { patient: P, visit: visit.id, items: [], subtotal: 0, total: 0, status: 'unpaid' }))
    );
    expect(made.filter(Boolean)).toHaveLength(1);
  });

  it('sums the patient’s other open bills', async () => {
    const a = await bill(100);
    await bill(250);
    expect(await openBalanceOf(T, P, a.id)).toEqual({ amount: 250, count: 1 });
  });

  it('counts how services were charged', async () => {
    await bill(300);
    await bill(100, { items: [{ description: ' Wound dressing ', quantity: 1, unitPrice: 100, total: 100 }] });
    const u = await serviceUsage(T, new Date(Date.now() - 86_400_000));
    expect(u.total[0].n).toBe(2);
    expect(u.fallback[0].n).toBe(1);
    expect(u.typed).toEqual([expect.objectContaining({ _id: 'wound dressing', label: 'Wound dressing', lines: 1, prices: [100] })]);
  });
});

describe('payment accounts and online pay', () => {
  async function account(fields: Partial<ReturnType<typeof newAccount>> = {}) {
    const a = { ...newAccount({ tenantId: T, ownerType: 'clinic', provider: 'paymongo', label: 'Clinic PayMongo', webhookToken: newId() + newId() }), ...fields };
    return saveAccount(a, true);
  }

  it('keeps one default per owner', async () => {
    const a = await account({ isDefault: true });
    const b = await account({ isDefault: true, provider: 'manual_qr', manual: { number: '0917', qrImage: 'data:image/png;base64,AAA' } });
    expect((await getAccount(T, a._id))!.isDefault).toBe(false);
    expect((await getAccount(T, b._id))!.manual).toMatchObject({ number: '0917', qrImage: 'data:image/png;base64,AAA' });

    const listed = await listAccountRows(T);
    const qr = listed.find((r) => r.record._id === b._id)!.record;
    expect(qr.manual).toMatchObject({ number: '0917', hasQr: true });
    expect(JSON.stringify(listed)).not.toContain('base64');
    expect(await payableAccounts(T, null)).toHaveLength(2);
  });

  it('finds an account by its webhook URL', async () => {
    const a = await account({ secretKeyEnc: 'enc' });
    expect((await accountByWebhookToken('paymongo', a.webhookToken))?._id).toBe(a._id);
    expect(await accountByWebhookToken('xendit', a.webhookToken)).toBeNull();
  });

  it('matches a provider notice only to a checkout this invoice started with this account', async () => {
    const a = await account();
    const inv = await bill(500);
    expect(await getPayInvoice(T, inv.id)).toMatchObject({ outstandingBalance: 500, pendingClaims: 0, patient: { email: 'ana@example.com' } });
    await addPayLink(T, inv.id, { checkoutId: 'cs_1', accountId: a._id, provider: 'paymongo', amount: 500 });
    expect(await invoiceForCheckout(T, 'cs_1', a._id)).toMatchObject({ _id: inv.id });
    expect(await invoiceForCheckout(T, 'cs_2', a._id)).toBeNull();
    expect(await invoiceForCheckout(await tenant('other'), 'cs_1', a._id)).toBeNull();
  });

  it('keeps the latest 50 checkouts of an invoice', async () => {
    const a = await account();
    const inv = await bill(500);
    for (let i = 0; i < 52; i++) await addPayLink(T, inv.id, { checkoutId: `cs_${i}`, accountId: a._id, provider: 'paymongo', amount: 500 });
    const links = await db().select().from(invoicePayLinks).where(eq(invoicePayLinks.invoiceId, inv.id));
    expect(links).toHaveLength(50);
  });

  it('a confirmed claim records its payment once; a refused one records nothing', async () => {
    const a = await account({ provider: 'manual_qr' });
    const inv = await bill(500);
    const staff = await user(T);
    expect(await addPaymentClaim(T, inv.id, { accountId: a._id, method: 'gcash', amount: 500, referenceNo: 'R1' })).toBe('added');
    const [claim] = (await getInvoice(T, inv.id))!.paymentClaims;

    const [one, two] = await Promise.all([
      decidePaymentClaim({ tenantId: T, invoiceId: inv.id, claimId: claim._id, action: 'confirm', userId: staff }),
      decidePaymentClaim({ tenantId: T, invoiceId: inv.id, claimId: claim._id, action: 'confirm', userId: staff }),
    ]);
    expect([one.ok, two.ok].sort()).toEqual([false, true]);
    const after = (await getInvoice(T, inv.id))!;
    expect(after.status).toBe('paid');
    expect(after.payments).toHaveLength(1);
    expect(after.paymentClaims[0]).toMatchObject({ status: 'confirmed', decidedBy: staff });
  });

  it('a claim that would overpay stays pending', async () => {
    const a = await account({ provider: 'manual_qr' });
    const inv = await bill(500);
    await addPaymentClaim(T, inv.id, { accountId: a._id, method: 'gcash', amount: 500, referenceNo: 'R1' });
    await addInvoicePayments(T, inv.id, [{ method: 'cash', amount: 500 }]);
    const [claim] = (await getInvoice(T, inv.id))!.paymentClaims;
    const r = await decidePaymentClaim({ tenantId: T, invoiceId: inv.id, claimId: claim._id, action: 'confirm', userId: await user(T) });
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect((await getInvoice(T, inv.id))!.paymentClaims[0].status).toBe('pending');
  });

  it('allows three waiting claims at most', async () => {
    const a = await account({ provider: 'manual_qr' });
    const inv = await bill(500);
    const add = () => addPaymentClaim(T, inv.id, { accountId: a._id, method: 'gcash', amount: 10, referenceNo: 'R' });
    expect(await Promise.all([add(), add(), add(), add()])).toEqual(expect.arrayContaining(['added', 'added', 'added', 'too-many']));
  });

  it('notes a refund and keeps past payments when the account is removed', async () => {
    const a = await account();
    const inv = await bill(500);
    await addPayLink(T, inv.id, { checkoutId: 'cs_1', accountId: a._id, provider: 'paymongo', amount: 500 });
    await addInvoicePayments(T, inv.id, [{ method: 'online', amount: 500, referenceNo: 'pay_1', accountId: a._id }]);
    expect(await markPaymentRefunded(await tenant('other'), a._id, 'pay_1', 'full')).toBe(false);
    expect(await markPaymentRefunded(T, a._id, 'pay_1', 200)).toBe(true);
    const [p] = await db().select().from(invoicePayments).where(eq(invoicePayments.invoiceId, inv.id));
    expect(p).toMatchObject({ refundedAmount: 200 });

    expect(await deleteAccount(T, a._id)).toBe(true);
    const [kept] = await db().select().from(invoicePayments).where(eq(invoicePayments.invoiceId, inv.id));
    expect(kept).toMatchObject({ amount: 500, accountId: null });
    expect(await db().select().from(invoicePayLinks).where(eq(invoicePayLinks.invoiceId, inv.id))).toHaveLength(0);
  });
});

describe('one payment, sent twice at once', () => {
  it('records a provider notice once and answers "already recorded" to the other', async () => {
    const a = await saveAccount(newAccount({ tenantId: T, ownerType: 'clinic', provider: 'paymongo', label: 'PM', webhookToken: newId() + newId() }), true);
    const inv = await bill(1000);
    await addPayLink(T, inv.id, { checkoutId: 'cs_1', accountId: a._id, provider: 'paymongo', amount: 300 });
    // Both deliveries read the checkout before either records it.
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    retrieveCheckout.mockImplementation(async () => {
      if (++waiting === 2) release();
      await both;
      return { paid: 300, paymentId: 'pay_1', method: 'gcash', metadata: null };
    });
    const event = { kind: 'paid', checkoutId: 'cs_1' } as any;
    const results = await Promise.all([applyAccountEvent(a, event), applyAccountEvent(a, event)]);
    expect(results.map((r) => (r.ok ? r.detail : r.error)).sort()).toEqual(['already recorded', 'payment recorded']);
    expect((await getInvoice(T, inv.id))!.totalPaid).toBe(300);
    expect(await applyAccountEvent(a, event)).toEqual({ ok: true, detail: 'already recorded' });
  });

  it('refuses an account reference already on the invoice, even once it is paid', async () => {
    const a = await saveAccount(newAccount({ tenantId: T, ownerType: 'clinic', provider: 'paymongo', label: 'PM', webhookToken: newId() + newId() }), true);
    const inv = await bill(500);
    const pay = { method: 'online' as const, amount: 250, referenceNo: 'pay_1', accountId: a._id };
    const raced = await Promise.all([1, 2, 3].map(() => addInvoicePayments(T, inv.id, [pay])));
    expect(raced.filter((r) => r.ok)).toHaveLength(1);
    expect(raced.filter((r) => !r.ok && r.alreadyRecorded)).toHaveLength(2);
    expect(await addInvoicePayments(T, inv.id, [{ ...pay, referenceNo: 'pay_2' }])).toMatchObject({ ok: true, row: { status: 'paid' } });
    expect(await addInvoicePayments(T, inv.id, [pay])).toMatchObject({ ok: false, status: 409, alreadyRecorded: true });
  });

  it('posts a PhilHealth payment once', async () => {
    const inv = await bill(5000);
    await db().update(invoices).set({ philhealthStatus: 'filed', philhealthAmount: 2000, philhealthPin: '12-345678901-2', philhealthCaseRateCode: 'CR1', philhealthServedOn: new Date() }).where(eq(invoices.id, inv.id));
    vi.mocked(requireTenantSession).mockResolvedValue({ tenantId: T, session: { userId: await user(T), email: 'a@x.dev', role: 'admin', tenantId: T } } as any);
    const pay = () =>
      updatePhilhealthClaim(new NextRequest(`http://x/api/philhealth/claims/${inv.id}`, { method: 'PUT', body: JSON.stringify({ action: 'pay', amount: 2000, date: new Date().toISOString() }) }), {
        params: Promise.resolve({ id: inv.id }),
      });
    const res = await Promise.all([pay(), pay(), pay()]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await getInvoice(T, inv.id))!.totalPaid).toBe(2000);
    // The check is made on the held invoice row, not only by the route.
    expect(await addInvoicePayments(T, inv.id, [{ method: 'philhealth', amount: 10 }], {}, undefined, { philhealthStatus: 'filed' })).toMatchObject({ ok: false, status: 409 });
  });
});

describe('HMO transmittals', () => {
  async function claimed(hmoId: string, total: number, insurance: Record<string, unknown> = {}) {
    return bill(total, { insurance: { provider: 'Maxicare', hmo: hmoId, loaNumber: 'LOA-1', memberId: 'M-1', ...insurance } });
  }

  it('sends, posts a remittance with withholding, and settles the transmittal', async () => {
    const hmo = await createHmo(T, { name: 'Maxicare', withholdingServicesRate: 2, withholdingProfessionalRate: 10 });
    const a = await claimed(hmo.id, 1000);
    const b = await claimed(hmo.id, 500);
    const staff = await user(T);
    const made = await createBatch({ tenantId: T, hmoId: hmo.id, invoiceIds: [a.id, b.id], userId: staff });
    if (!made.ok) throw new Error(made.error);
    expect(await createBatch({ tenantId: T, hmoId: hmo.id, invoiceIds: [a.id], userId: staff })).toMatchObject({ ok: false, status: 409 });

    expect(await claimHold(T, (await getInvoice(T, a.id))!, 'refund')).toMatch(/draft transmittal TR-\d+.*Take it out/);
    expect(await recordRemittance({ tenantId: T, batchId: made.batchId, userId: staff, date: new Date(), form2307Received: false, lines: [] })).toMatchObject({ ok: false, status: 409 });

    expect(await submitBatch(T, made.batchId)).toEqual({ ok: true });
    expect(await claimHold(T, (await getInvoice(T, a.id))!, 'refund')).toMatch(/sent to Maxicare in transmittal TR-\d+.*then refund it/);

    const r = await recordRemittance({
      tenantId: T,
      batchId: made.batchId,
      userId: staff,
      date: new Date('2030-10-15T00:00:00Z'),
      reference: 'CHK 1234',
      form2307Received: true,
      lines: [
        { invoiceId: a.id, paid: 980, withheld: 20 },
        { invoiceId: b.id, paid: 490, withheld: 10 },
      ],
    });
    expect(r).toMatchObject({ ok: true, posted: 2, failed: [] });

    const invA = (await getInvoice(T, a.id))!;
    expect(invA.status).toBe('paid');
    expect(invA.payments.map((p) => [p.method, p.amount])).toEqual([
      ['hmo', 980],
      ['cwt', 20],
    ]);
    expect(invA.payments[0].referenceNo).toMatch(/^TR-\d+ · CHK 1234$/);
    expect(invA.insurance).toMatchObject({ status: 'paid', paidAmount: 980, withheldAmount: 20 });

    const batch = (await getBatch(T, made.batchId))!;
    expect(batch.status).toBe('paid');
    expect(batch.remittances[0]).toMatchObject({ net: 1470, withheld: 30, form2307Received: true });
    expect(await claimHold(T, invA, 'refund')).toBeNull();
  });

  it('leaves a part-paid claim open, sends a refused one back, and reports one the bill refused', async () => {
    const hmo = await createHmo(T, { name: 'Maxicare' });
    const a = await claimed(hmo.id, 1000);
    const b = await claimed(hmo.id, 500);
    const staff = await user(T);
    const made = await createBatch({ tenantId: T, hmoId: hmo.id, invoiceIds: [a.id, b.id], userId: staff });
    if (!made.ok) throw new Error(made.error);
    await submitBatch(T, made.batchId);
    // Paid at the desk meanwhile: the HMO's payment no longer fits.
    await addInvoicePayments(T, b.id, [{ method: 'cash', amount: 450 }]);

    const r = await recordRemittance({
      tenantId: T,
      batchId: made.batchId,
      userId: staff,
      date: new Date(),
      form2307Received: false,
      lines: [
        { invoiceId: a.id, paid: 400, withheld: 0 },
        { invoiceId: b.id, paid: 100, withheld: 0 },
      ],
    });
    expect(r).toMatchObject({ ok: true, posted: 1, failed: [{ invoiceNumber: b.invoiceNumber }] });
    let batch = (await getBatch(T, made.batchId))!;
    expect(batch.status).toBe('partial');
    expect(batch.claims.find((c: any) => c.invoiceNumber === a.invoiceNumber)).toMatchObject({ paid: 400, status: 'pending' });
    expect((await getInvoice(T, a.id))!.insurance).toMatchObject({ status: 'approved' });

    await recordRemittance({
      tenantId: T,
      batchId: made.batchId,
      userId: staff,
      date: new Date(),
      form2307Received: false,
      lines: [{ invoiceId: b.id, paid: 0, withheld: 0, denied: true, denialReason: 'Not covered' }],
    });
    expect((await getInvoice(T, b.id))!.insurance).toMatchObject({ status: 'rejected', denialReason: 'Not covered' });

    expect(await closeBatch(T, made.batchId)).toEqual({ ok: true });
    batch = (await getBatch(T, made.batchId))!;
    expect(batch.status).toBe('closed');
    expect(batch.claims.map((c: any) => c.status).sort()).toEqual(['denied', 'short_paid']);
    expect((await getInvoice(T, a.id))!.insurance).toMatchObject({ status: 'paid', denialReason: 'Transmittal closed with the rest unpaid' });
  });

  it('works out the withholding to expect at the payer’s rates today', async () => {
    const inv = await bill(1000, { subtotal: 500, professionalFee: 500, taxBreakdown: {} as any });
    const claims = [{ invoice: inv.id, amount: 1000, paid: 0, withheld: 0, status: 'pending' as const }];
    expect((await claimInvoiceStates(T, claims, { withholdingServicesRate: 2, withholdingProfessionalRate: 10 }))[inv.id].suggestedWithheld).toBe(60);
    expect((await claimInvoiceStates(T, claims, { withholdingServicesRate: 1, withholdingProfessionalRate: 5 }))[inv.id].suggestedWithheld).toBe(30);
    expect((await claimInvoiceStates(T, claims))[inv.id].suggestedWithheld).toBeNull();
  });
});

describe('BIR serials', () => {
  const bir = (o: Record<string, unknown> = {}) => birSettingsOf({ enabled: true, serialPrefix: 'SI', serialStart: 1, serialEnd: 3, ...o });

  it('issues each invoice one serial, in order, with no gaps, even when printed at once', async () => {
    const staff = await user(T);
    const [a, b] = [await bill(100), await bill(100)];
    const issued = await Promise.all([a, a, b].map((inv) => issueBirSerial({ tenantId: T, invoiceId: inv.id, userId: staff, bir: bir() })));
    const serialA = issued[0].ok && issued[0].serialNo;
    expect(issued[1]).toMatchObject({ ok: true, serialNo: serialA });
    const serials = issued.map((r) => (r.ok ? r.serialNo : '')).sort();
    expect(new Set(serials)).toEqual(new Set(['SI-0000001', 'SI-0000002']));
  });

  it('starts a new range where BIR says and stops at its end', async () => {
    const staff = await user(T);
    const first = await issueBirSerial({ tenantId: T, invoiceId: (await bill(1)).id, userId: staff, bir: bir({ serialStart: 101, serialEnd: 102 }) });
    expect(first).toMatchObject({ ok: true });
    await issueBirSerial({ tenantId: T, invoiceId: (await bill(1)).id, userId: staff, bir: bir({ serialStart: 101, serialEnd: 102 }) });
    const used = await issueBirSerial({ tenantId: T, invoiceId: (await bill(1)).id, userId: staff, bir: bir({ serialStart: 101, serialEnd: 102 }) });
    expect(used).toMatchObject({ ok: false, status: 409 });
    const [c] = await db().select().from(counters).where(and(eq(counters.tenantId, T), eq(counters.key, 'bir-sales-invoice:SI')));
    expect(c.seq).toBe(102);
  });

  it('starts a new prefix past what was printed under it before', async () => {
    const inv = await bill(1);
    await db().update(invoices).set({ birSerialNo: 'NEW-0000040' }).where(eq(invoices.id, inv.id));
    expect((await highestIssuedByPrefix(T)).get('NEW')).toBe(40);
    const r = await issueBirSerial({ tenantId: T, invoiceId: (await bill(1)).id, userId: await user(T), bir: bir({ serialPrefix: 'NEW', serialEnd: 0 }) });
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && Number(r.serialNo.split('-').pop())).toBe(41);
  });
});
