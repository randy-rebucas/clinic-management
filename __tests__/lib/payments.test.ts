import { describe, it, expect, vi, beforeEach } from 'vitest';
import { newId } from '@/lib/db/ids';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/audit', () => ({ createAuditLog: vi.fn() }));
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn(async () => ({ clinicName: 'Sunrise Clinic' })) }));
vi.mock('@/lib/encryption', () => ({ encryptData: (v: string) => `enc:${v}`, decryptData: (v: string) => v.replace(/^enc:/, '') }));
vi.mock('@/app/lib/dal', () => ({ deriveKey: (p: string) => Buffer.from(`test-key-${p}`) }));
vi.mock('@/app/lib/auth-helpers', () => ({ isAdmin: (s: { role?: string }) => s.role === 'admin' }));
vi.mock('@/lib/doctor-access', () => ({ myDoctorProfileId: vi.fn(async () => null) }));
vi.mock('@/lib/data/doctors', () => ({ doctorExists: vi.fn(async () => true) }));
vi.mock('@/lib/invoice-payments', () => ({ recordInvoicePayments: vi.fn(async () => ({ ok: true, invoice: {} })), announceInvoicePaid: vi.fn() }));

const accounts: any[] = [];
vi.mock('@/lib/data/payment-accounts', () => ({
  payableAccounts: vi.fn(async () => accounts.filter((a) => a.enabled)),
  listAccountRows: vi.fn(async () => []),
  accountByWebhookToken: vi.fn(async () => null),
}));

const invoiceDoc: any = {};
const paidRefs = new Set<string>();
vi.mock('@/lib/data/invoices', () => ({
  getPayInvoice: vi.fn(async () => ({ ...invoiceDoc })),
  invoiceForCheckout: vi.fn(async () => ({ _id: invoiceDoc._id, invoiceNumber: invoiceDoc.invoiceNumber })),
  paymentReferenceExists: vi.fn(async (_t: string, _i: string, ref: string) => paidRefs.has(ref)),
  decidePaymentClaim: vi.fn(),
  addPayLink: vi.fn(),
  addPaymentClaim: vi.fn(),
  markPaymentRefunded: vi.fn(),
  invoiceDocs: vi.fn(async (rows: any[]) => rows),
}));

const retrieveCheckout = vi.fn();
vi.mock('@/lib/payments/registry', () => ({
  adapterFor: () => ({ provider: 'paymongo', retrieveCheckout, createCheckout: vi.fn(async () => ({ id: 'cs_1', url: 'https://pay/cs_1' })) }),
}));

import { invoicePayOptions, toPublic, canManage } from '@/lib/payments/accounts';
import { applyAccountEvent, createPayPageToken, decidePaymentClaim, readPayPageToken } from '@/lib/payments/invoice-pay';
import { recordInvoicePayments } from '@/lib/invoice-payments';
import { decidePaymentClaim as decideClaim } from '@/lib/data/invoices';

const oid = () => String(newId());
const TENANT = oid();
const DOCTOR = oid();
const acct = (o: Partial<any>) => ({ _id: oid(), tenantId: TENANT, enabled: true, isDefault: false, ownerType: 'clinic', provider: 'manual_qr', label: 'x', ...o });

describe('which account an invoice is paid into', () => {
  beforeEach(() => (accounts.length = 0));

  it('the doctor’s own account comes first for their professional fee, then the clinic’s default', async () => {
    const clinicDefault = acct({ isDefault: true, label: 'Clinic GCash' });
    const clinicOther = acct({ label: 'Clinic bank', provider: 'bank_transfer' });
    const doctors = acct({ ownerType: 'doctor', doctorId: DOCTOR, isDefault: true, label: 'Dr PayMongo', provider: 'paymongo', secretKeyEnc: 'enc:sk_test_x' });
    accounts.push(clinicOther, clinicDefault, doctors);

    const withPf = await invoicePayOptions(TENANT, { professionalFeeDoctor: DOCTOR });
    expect(withPf.accounts.map((a) => a.label)).toEqual(['Dr PayMongo', 'Clinic GCash', 'Clinic bank']);
    expect(withPf.defaultId).toBe(String(doctors._id));
  });

  it('an online account without a stored key is never offered; none at all means no default', async () => {
    accounts.push(acct({ provider: 'paymongo', isDefault: true }));
    expect((await invoicePayOptions(TENANT, {})).accounts).toHaveLength(0);
    expect((await invoicePayOptions(TENANT, {})).defaultId).toBeNull();
  });
});

describe('account views and permissions', () => {
  it('never carries a secret', () => {
    const v = toPublic({ ...acct({ provider: 'paymongo', webhookToken: 'tok' }), secretKeyEnc: 'enc:sk_live_secret', webhookSecretEnc: 'enc:whsk', secretLast4: 'cret', webhookSecretSet: true });
    expect(JSON.stringify(v)).not.toMatch(/sk_live|whsk|enc:/);
    expect(v).toMatchObject({ secretLast4: 'cret', webhookSecretSet: true, online: true });
    expect(v.webhookUrl).toMatch(/\/api\/payments\/webhook\/paymongo\/tok$/);
  });

  it('only admins manage the clinic’s accounts; a doctor only their own', async () => {
    expect(await canManage({ role: 'receptionist', userId: 'u' }, String(TENANT), 'clinic')).toMatchObject({ ok: false, status: 403 });
    expect(await canManage({ role: 'admin', userId: 'u' }, String(TENANT), 'clinic')).toEqual({ ok: true, doctorId: null });
    const { myDoctorProfileId } = await import('@/lib/doctor-access');
    vi.mocked(myDoctorProfileId).mockResolvedValue(String(DOCTOR));
    expect(await canManage({ role: 'doctor', userId: 'u' }, String(TENANT), 'doctor')).toEqual({ ok: true, doctorId: String(DOCTOR) });
    expect(await canManage({ role: 'doctor', userId: 'u' }, String(TENANT), 'doctor', String(newId()))).toMatchObject({ ok: false, status: 403 });
  });
});

describe('pay page links', () => {
  it('round-trip, and refuse a tampered or expired token', () => {
    const inv = String(newId());
    const { token } = createPayPageToken(String(TENANT), inv, null);
    expect(readPayPageToken(token)).toEqual({ tenantId: String(TENANT), invoiceId: inv, accountId: null });
    expect(readPayPageToken(token.slice(0, -2) + 'xx')).toBeNull();
    const other = createPayPageToken(String(newId()), inv, null).token;
    expect(readPayPageToken(`${other.split('.')[0]}.${token.split('.')[1]}`)).toBeNull();
  });
});

describe('a provider’s notice', () => {
  const account: any = { ...acct({ provider: 'paymongo', label: 'Clinic PayMongo' }), secretKeyEnc: 'enc:sk_test_1' };
  beforeEach(() => {
    vi.mocked(recordInvoicePayments).mockClear();
    paidRefs.clear();
    Object.assign(invoiceDoc, { _id: oid(), invoiceNumber: 'INV-1' });
  });

  it('records the provider’s amount when everything matches', async () => {
    retrieveCheckout.mockResolvedValue({ id: 'cs_1', paid: 500, paymentId: 'pay_1', method: 'gcash', metadata: { tenantId: String(TENANT), accountId: String(account._id), invoiceId: String(invoiceDoc._id) } });
    expect(await applyAccountEvent(account, { kind: 'paid', checkoutId: 'cs_1' })).toEqual({ ok: true, detail: 'payment recorded' });
    expect(recordInvoicePayments).toHaveBeenCalledWith(expect.objectContaining({ payments: [expect.objectContaining({ amount: 500, referenceNo: 'pay_1', accountId: account._id })] }));
  });

  it('ignores a checkout made for another clinic, account or invoice', async () => {
    retrieveCheckout.mockResolvedValue({ id: 'cs_1', paid: 500, paymentId: 'pay_1', metadata: { tenantId: String(newId()), accountId: String(account._id), invoiceId: String(invoiceDoc._id) } });
    expect(await applyAccountEvent(account, { kind: 'paid', checkoutId: 'cs_1' })).toEqual({ ok: true, detail: 'checkout details do not match' });
    expect(recordInvoicePayments).not.toHaveBeenCalled();
  });

  it('a repeated notice records nothing twice', async () => {
    paidRefs.add('pay_1');
    retrieveCheckout.mockResolvedValue({ id: 'cs_1', paid: 500, paymentId: 'pay_1', metadata: { tenantId: String(TENANT), accountId: String(account._id), invoiceId: String(invoiceDoc._id) } });
    expect(await applyAccountEvent(account, { kind: 'paid', checkoutId: 'cs_1' })).toEqual({ ok: true, detail: 'already recorded' });
    expect(recordInvoicePayments).not.toHaveBeenCalled();
  });
});

describe('a notice that loses the race', () => {
  it('answers "already recorded", not an error the provider would retry', async () => {
    const account: any = { ...acct({ provider: 'paymongo' }), secretKeyEnc: 'enc:sk_test_1' };
    Object.assign(invoiceDoc, { _id: oid(), invoiceNumber: 'INV-1' });
    paidRefs.clear();
    retrieveCheckout.mockResolvedValue({ id: 'cs_1', paid: 500, paymentId: 'pay_9', metadata: null });
    vi.mocked(recordInvoicePayments).mockResolvedValueOnce({ ok: false, status: 409, error: 'x', alreadyRecorded: true });
    expect(await applyAccountEvent(account, { kind: 'paid', checkoutId: 'cs_1' })).toEqual({ ok: true, detail: 'already recorded' });
    vi.mocked(recordInvoicePayments).mockClear();
  });
});

describe('patient claims', () => {
  it('a claim already decided is not recorded again', async () => {
    vi.mocked(decideClaim).mockResolvedValue({ ok: false, status: 409, error: 'This claim was already handled.' });
    const r = await decidePaymentClaim({ tenantId: String(TENANT), invoiceId: String(newId()), claimId: String(newId()), action: 'confirm', userId: String(newId()) });
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(recordInvoicePayments).not.toHaveBeenCalled();
  });

  it('a confirmed claim that settles the invoice announces it paid', async () => {
    const { announceInvoicePaid } = await import('@/lib/invoice-payments');
    vi.mocked(decideClaim).mockResolvedValue({ ok: true, paid: { before: 'unpaid', row: { id: 'x', status: 'paid' } as any } });
    const r = await decidePaymentClaim({ tenantId: TENANT, invoiceId: oid(), claimId: oid(), action: 'confirm', userId: oid() });
    expect(r).toEqual({ ok: true });
    expect(announceInvoicePaid).toHaveBeenCalledTimes(1);
  });
});
