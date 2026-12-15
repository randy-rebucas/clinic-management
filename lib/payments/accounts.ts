import 'server-only';
import { randomBytes } from 'crypto';
import { isOnlineProvider } from './providers';
import { isHexId } from '@/lib/db/ids';
import { doctorExists } from '@/lib/data/doctors';
import { listAccountRows, payableAccounts, type PaymentAccountRecord } from '@/lib/data/payment-accounts';
import { decryptData, encryptData } from '@/lib/encryption';
import { isAdmin } from '@/app/lib/auth-helpers';
import { myDoctorProfileId } from '@/lib/doctor-access';
import { adapterFor } from './registry';
import type { GatewayCredentials } from './types';
import type { AccountInput, PaymentAccountView } from './account-schema';

/**
 * Clinics' and doctors' own payment accounts (lib/data/payment-accounts.ts): who may manage them,
 * the view sent to browsers (never a secret), and which account an invoice is paid into.
 */

export const newWebhookToken = () => randomBytes(24).toString('base64url');

function appBase(): string {
  return (process.env.APP_BASE_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/$/, '');
}

export function webhookUrlFor(acct: Pick<PaymentAccountRecord, 'provider' | 'webhookToken'>): string {
  return `${appBase()}/api/payments/webhook/${acct.provider}/${acct.webhookToken}`;
}

export function toPublic(acct: any, doctorNames?: Map<string, string>): PaymentAccountView {
  const online = isOnlineProvider(acct.provider);
  const doctorId = acct.doctorId ? String(acct.doctorId) : null;
  return {
    id: String(acct._id),
    ownerType: acct.ownerType,
    doctorId,
    doctorName: doctorId ? doctorNames?.get(doctorId) ?? null : null,
    provider: acct.provider,
    label: acct.label,
    isDefault: !!acct.isDefault,
    enabled: acct.enabled !== false,
    online,
    secretLast4: online ? acct.secretLast4 ?? null : null,
    webhookSecretSet: online ? !!acct.webhookSecretSet : false,
    publicKey: acct.publicKey ?? null,
    mode: acct.mode ?? null,
    webhookUrl: online ? webhookUrlFor(acct) : null,
    manual: online
      ? null
      : {
          accountName: acct.manual?.accountName ?? '',
          number: acct.manual?.number ?? '',
          bankName: acct.manual?.bankName ?? '',
          instructions: acct.manual?.instructions ?? '',
          hasQr: !!acct.manual?.hasQr,
        },
    verifiedAt: acct.verifiedAt ? new Date(acct.verifiedAt).toISOString() : null,
    lastWebhookAt: acct.lastWebhookAt ? new Date(acct.lastWebhookAt).toISOString() : null,
  };
}

/** A loaded account (with its secrets and QR) as browsers see it. */
export function accountView(acct: PaymentAccountRecord): PaymentAccountView {
  return toPublic({ ...acct, webhookSecretSet: !!acct.webhookSecretEnc, manual: acct.manual ? { ...acct.manual, hasQr: !!acct.manual.qrImage } : undefined });
}

/** Accounts of a clinic, as browsers see them. `doctorId` narrows to one doctor's. */
export async function listAccounts(tenantId: string, opts: { doctorId?: string | null; ownerType?: 'clinic' | 'doctor' } = {}): Promise<PaymentAccountView[]> {
  const rows = await listAccountRows(tenantId, opts);
  return rows.map((r) => toPublic(r.record, r.doctorNames));
}

export type ManageScope = { ok: true; doctorId: string | null } | { ok: false; status: number; error: string };

/**
 * May this staff member manage accounts of `ownerType` (for `doctorId`)? Clinic accounts: clinic
 * admins. A doctor's account: that doctor, or a clinic admin.
 */
export async function canManage(
  session: { role?: string; userId: string },
  tenantId: string,
  ownerType: 'clinic' | 'doctor',
  doctorId?: string | null
): Promise<ManageScope> {
  if (ownerType === 'clinic') {
    return isAdmin(session) ? { ok: true, doctorId: null } : { ok: false, status: 403, error: 'Only clinic admins manage the clinic’s payment accounts.' };
  }
  const mine = await myDoctorProfileId(tenantId, session.userId);
  const target = doctorId || mine;
  if (!target || !isHexId(target.toLowerCase())) return { ok: false, status: 400, error: 'Choose the doctor this account belongs to.' };
  if (!isAdmin(session) && target.toLowerCase() !== mine?.toLowerCase()) return { ok: false, status: 403, error: 'You can only manage your own payment account.' };
  const exists = await doctorExists(tenantId, target.toLowerCase());
  return exists ? { ok: true, doctorId: target.toLowerCase() } : { ok: false, status: 404, error: 'Doctor not found' };
}

/** The account with its decrypted credentials, for a server-side call to its provider. */
export async function loadCredentials(acct: Pick<PaymentAccountRecord, 'secretKeyEnc' | 'webhookSecretEnc' | 'publicKey' | 'mode'>): Promise<GatewayCredentials | null> {
  if (!acct.secretKeyEnc) return null;
  try {
    return {
      secretKey: decryptData(acct.secretKeyEnc),
      webhookSecret: acct.webhookSecretEnc ? decryptData(acct.webhookSecretEnc) : undefined,
      publicKey: acct.publicKey,
      mode: acct.mode,
    };
  } catch (error) {
    console.error(`Payment account ${(acct as any)._id}: keys could not be decrypted`, error);
    return null;
  }
}

/**
 * Apply a form's values to an account: secrets are encrypted and checked with the provider
 * first; a blank secret keeps the stored one. Returns an error message to show, or null.
 */
export async function applyAccountInput(acct: PaymentAccountRecord, input: AccountInput, isNew: boolean): Promise<string | null> {
  acct.label = input.label;
  if (input.enabled !== undefined) acct.enabled = input.enabled;
  if (isOnlineProvider(acct.provider)) {
    const adapter = adapterFor(acct.provider);
    if (!adapter) return 'This provider can’t be connected yet.';
    if (input.publicKey !== undefined) acct.publicKey = input.publicKey || undefined;
    if (acct.provider === 'maya' && !acct.publicKey) return 'Enter the Maya public key (pk-…).';
    if (input.secretKey) {
      const test = await adapter.testConnection({ secretKey: input.secretKey, publicKey: acct.publicKey });
      if (!test.ok) return test.error;
      acct.secretKeyEnc = encryptData(input.secretKey);
      acct.secretLast4 = input.secretKey.slice(-4);
      acct.mode = test.mode;
      acct.verifiedAt = new Date();
    } else if (isNew) {
      return 'Enter the secret key.';
    }
    if (input.webhookSecret) acct.webhookSecretEnc = encryptData(input.webhookSecret);
  } else {
    const m = input.manual ?? {};
    if (acct.provider === 'bank_transfer' && !(m.bankName && m.number)) return 'Enter the bank and the account number.';
    if (acct.provider === 'manual_qr' && !(m.qrImage || m.number || (!isNew && acct.manual?.qrImage))) return 'Upload the QR code or enter the GCash / Maya number.';
    acct.manual = {
      accountName: m.accountName,
      number: m.number,
      bankName: m.bankName,
      instructions: m.instructions,
      // Blank keeps the stored QR; '' from the form's "remove" clears it.
      qrImage: m.qrImage === undefined ? acct.manual?.qrImage : m.qrImage || undefined,
    };
  }
  return null;
}

export interface InvoicePayOptions {
  /** Accounts the patient may pay this invoice into, the default first. */
  accounts: PaymentAccountRecord[];
  defaultId: string | null;
}

/**
 * Where an invoice can be paid: a doctor's own enabled accounts when the invoice bills that
 * doctor's professional fee (their default first), then the clinic's. The platform's account
 * is never among them.
 */
export async function invoicePayOptions(tenantId: string, invoice: { professionalFeeDoctor?: unknown }): Promise<InvoicePayOptions> {
  const fee = invoice.professionalFeeDoctor;
  const doctorId = fee ? String((fee as any)?._id ?? fee) : null;
  const rows = await payableAccounts(String(tenantId), doctorId);
  const usable = rows.filter((a) => !isOnlineProvider(a.provider) || (a.secretKeyEnc && adapterFor(a.provider)));
  const rank = (a: PaymentAccountRecord) => (a.ownerType === 'doctor' ? 0 : 2) + (a.isDefault ? 0 : 1);
  usable.sort((a, b) => rank(a) - rank(b));
  return { accounts: usable, defaultId: usable[0] ? String(usable[0]._id) : null };
}
