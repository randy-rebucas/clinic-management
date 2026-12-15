import 'server-only';

import { and, asc, desc, eq, getTableColumns, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { doctors, invoicePayLinks, invoicePaymentClaims, invoicePayments, paymentAccounts } from '@/lib/db/schema';
import type { PaymentProvider } from '@/lib/payments/providers';

/**
 * Clinics' and doctors' own payment accounts (Postgres). Replaces models/PaymentAccount.
 *
 * Records keep the Mongoose shape the payment code was written against: `_id`, `tenantId`,
 * `doctorId`, `createdBy`, and `manual` with its `qrImage` (its own column here, so lists can
 * leave the large data URL out). Secrets are only ever on the server: browsers get
 * lib/payments/accounts `toPublic`.
 */

type Row = typeof paymentAccounts.$inferSelect;

export type PaymentAccountManualRecord = {
  accountName?: string;
  number?: string;
  bankName?: string;
  instructions?: string;
  qrImage?: string;
};

export type PaymentAccountRecord = {
  _id: string;
  tenantId: string;
  ownerType: 'clinic' | 'doctor';
  doctorId?: string;
  provider: PaymentProvider;
  label: string;
  isDefault: boolean;
  enabled: boolean;
  secretKeyEnc?: string;
  webhookSecretEnc?: string;
  publicKey?: string;
  secretLast4?: string;
  mode?: 'live' | 'test';
  webhookToken: string;
  manual?: PaymentAccountManualRecord;
  verifiedAt?: Date;
  lastWebhookAt?: Date;
  createdBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
};

const lower = (id: string) => id.toLowerCase();
const opt = <T>(v: T | null | undefined): T | undefined => (v === null || v === undefined ? undefined : v);

export function accountRecord(r: Row): PaymentAccountRecord {
  const manual = r.manual || r.manualQrImage ? { ...(r.manual ?? {}), ...(r.manualQrImage ? { qrImage: r.manualQrImage } : {}) } : undefined;
  return {
    _id: r.id,
    tenantId: r.tenantId,
    ownerType: r.ownerType,
    doctorId: opt(r.doctorId),
    provider: r.provider,
    label: r.label,
    isDefault: r.isDefault,
    enabled: r.enabled,
    secretKeyEnc: opt(r.secretKeyEnc),
    webhookSecretEnc: opt(r.webhookSecretEnc),
    publicKey: opt(r.publicKey),
    secretLast4: opt(r.secretLast4),
    mode: opt(r.mode),
    webhookToken: r.webhookToken,
    manual,
    verifiedAt: opt(r.verifiedAt),
    lastWebhookAt: opt(r.lastWebhookAt),
    createdBy: opt(r.createdById),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** One of this clinic's accounts, with its secrets and QR. */
export async function getAccount(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<PaymentAccountRecord | null> {
  if (!isHexId(lower(String(id)))) return null;
  const [row] = await db
    .select()
    .from(paymentAccounts)
    .where(and(eq(paymentAccounts.tenantId, tenantId), eq(paymentAccounts.id, lower(String(id)))))
    .limit(1);
  return row ? accountRecord(row) : null;
}

/** The account a webhook URL names, with its secrets. */
export async function accountByWebhookToken(provider: string, token: string, db: DbOrTx = getDb()): Promise<PaymentAccountRecord | null> {
  const [row] = await db
    .select()
    .from(paymentAccounts)
    .where(and(eq(paymentAccounts.provider, provider as PaymentProvider), eq(paymentAccounts.webhookToken, token)))
    .limit(1);
  return row ? accountRecord(row) : null;
}

/**
 * Accounts of a clinic for its settings page: the QR image left out, `webhookSecretSet` and
 * `manual.hasQr` in its place, and each doctor's display name. Clinic accounts first, then each
 * owner's default.
 */
export async function listAccountRows(
  tenantId: string,
  opts: { doctorId?: string | null; ownerType?: 'clinic' | 'doctor' } = {},
  db: DbOrTx = getDb()
) {
  const conds = [eq(paymentAccounts.tenantId, tenantId)];
  if (opts.ownerType) conds.push(eq(paymentAccounts.ownerType, opts.ownerType));
  if (opts.doctorId) {
    if (!isHexId(lower(opts.doctorId))) return [];
    conds.push(eq(paymentAccounts.doctorId, lower(opts.doctorId)));
  }
  const { manualQrImage: _qr, secretKeyEnc: _sk, webhookSecretEnc: _ws, ...cols } = getTableColumns(paymentAccounts);
  const rows = await db
    .select({
      ...cols,
      webhookSecretSet: sql<boolean>`${paymentAccounts.webhookSecretEnc} is not null`,
      hasQr: sql<boolean>`${paymentAccounts.manualQrImage} is not null`,
    })
    .from(paymentAccounts)
    .where(and(...conds))
    .orderBy(asc(paymentAccounts.ownerType), desc(paymentAccounts.isDefault), asc(paymentAccounts.createdAt));
  const list = rows;
  const doctorIds = [...new Set(list.map((r) => r.doctorId).filter((d): d is string => !!d))];
  const names = new Map<string, string>();
  if (doctorIds.length) {
    const ds = await db
      .select({ id: doctors.id, title: doctors.title, firstName: doctors.firstName, lastName: doctors.lastName })
      .from(doctors)
      .where(and(inArray(doctors.id, doctorIds), eq(doctors.tenantId, tenantId)));
    for (const d of ds) names.set(d.id, [d.title, d.firstName, d.lastName].filter(Boolean).join(' '));
  }
  return list.map((r) => ({
    record: {
      ...accountRecord({ ...r, manualQrImage: null, secretKeyEnc: null, webhookSecretEnc: null } as Row),
      webhookSecretSet: r.webhookSecretSet,
      manual: r.manual || r.hasQr ? { ...(r.manual ?? {}), hasQr: r.hasQr } : undefined,
    },
    doctorNames: names,
  }));
}

/** Enabled accounts of the clinic, and of `doctorId` when given, with secrets and QR. */
export async function payableAccounts(tenantId: string, doctorId: string | null, db: DbOrTx = getDb()): Promise<PaymentAccountRecord[]> {
  const owner = doctorId && isHexId(lower(doctorId))
    ? or(eq(paymentAccounts.ownerType, 'clinic'), and(eq(paymentAccounts.ownerType, 'doctor'), eq(paymentAccounts.doctorId, lower(doctorId))))
    : eq(paymentAccounts.ownerType, 'clinic');
  const rows = await db
    .select()
    .from(paymentAccounts)
    .where(and(eq(paymentAccounts.tenantId, tenantId), eq(paymentAccounts.enabled, true), owner))
    .orderBy(asc(paymentAccounts.createdAt));
  return rows.map(accountRecord);
}

/** Does this owner already have a default account? */
export async function ownerHasDefault(tenantId: string, ownerType: 'clinic' | 'doctor', doctorId: string | null | undefined, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({ id: paymentAccounts.id })
    .from(paymentAccounts)
    .where(
      and(
        eq(paymentAccounts.tenantId, tenantId),
        eq(paymentAccounts.ownerType, ownerType),
        doctorId ? eq(paymentAccounts.doctorId, lower(doctorId)) : isNull(paymentAccounts.doctorId),
        eq(paymentAccounts.isDefault, true)
      )
    )
    .limit(1);
  return !!row;
}

function columnsOf(a: PaymentAccountRecord) {
  const { qrImage, ...manual } = a.manual ?? {};
  const hasManual = Object.values(manual).some((v) => v !== undefined && v !== null && v !== '');
  return {
    ownerType: a.ownerType,
    doctorId: a.doctorId ? lower(a.doctorId) : null,
    provider: a.provider,
    label: a.label,
    isDefault: a.isDefault,
    enabled: a.enabled,
    secretKeyEnc: a.secretKeyEnc ?? null,
    webhookSecretEnc: a.webhookSecretEnc ?? null,
    publicKey: a.publicKey ?? null,
    secretLast4: a.secretLast4 ?? null,
    mode: a.mode ?? null,
    webhookToken: a.webhookToken,
    manual: a.manual && hasManual ? manual : a.manual ? {} : null,
    manualQrImage: qrImage || null,
    verifiedAt: a.verifiedAt ?? null,
    lastWebhookAt: a.lastWebhookAt ?? null,
  };
}

/**
 * Save an account as edited in memory (new when `isNew`). When it is its owner's default, the
 * owner's other default is cleared first, in the same transaction (one default per owner).
 */
export async function saveAccount(a: PaymentAccountRecord, isNew: boolean, db: DbOrTx = getDb()): Promise<PaymentAccountRecord> {
  return db.transaction(async (tx) => {
    if (a.isDefault) {
      await tx
        .update(paymentAccounts)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(
          and(
            eq(paymentAccounts.tenantId, a.tenantId),
            eq(paymentAccounts.ownerType, a.ownerType),
            a.doctorId ? eq(paymentAccounts.doctorId, lower(a.doctorId)) : isNull(paymentAccounts.doctorId),
            eq(paymentAccounts.isDefault, true),
            ne(paymentAccounts.id, a._id)
          )
        );
    }
    const [row] = isNew
      ? await tx
          .insert(paymentAccounts)
          .values({ id: a._id, tenantId: a.tenantId, createdById: a.createdBy ?? null, ...columnsOf(a) })
          .returning()
      : await tx
          .update(paymentAccounts)
          .set({ ...columnsOf(a), updatedAt: new Date() })
          .where(and(eq(paymentAccounts.tenantId, a.tenantId), eq(paymentAccounts.id, a._id)))
          .returning();
    return accountRecord(row);
  });
}

/** A new, unsaved account record. */
export function newAccount(fields: Pick<PaymentAccountRecord, 'tenantId' | 'ownerType' | 'provider' | 'label' | 'webhookToken'> & { doctorId?: string | null; createdBy?: string }): PaymentAccountRecord {
  return {
    _id: newId(),
    tenantId: fields.tenantId,
    ownerType: fields.ownerType,
    doctorId: fields.doctorId ? lower(fields.doctorId) : undefined,
    provider: fields.provider,
    label: fields.label,
    isDefault: false,
    enabled: true,
    webhookToken: fields.webhookToken,
    createdBy: fields.createdBy,
  };
}

/**
 * Remove an account and its keys. Postgres keeps the references Mongo left dangling honest: past
 * payments and claims keep their record without the account, and its unpaid checkouts are dropped
 * (no notice can reach a deleted account's webhook).
 */
export async function deleteAccount(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(lower(id))) return false;
  const accountId = lower(id);
  return db.transaction(async (tx) => {
    const [held] = await tx
      .select({ id: paymentAccounts.id })
      .from(paymentAccounts)
      .where(and(eq(paymentAccounts.tenantId, tenantId), eq(paymentAccounts.id, accountId)))
      .for('update');
    if (!held) return false;
    await tx.update(invoicePayments).set({ accountId: null }).where(eq(invoicePayments.accountId, accountId));
    await tx.update(invoicePaymentClaims).set({ accountId: null }).where(eq(invoicePaymentClaims.accountId, accountId));
    await tx.delete(invoicePayLinks).where(eq(invoicePayLinks.accountId, accountId));
    await tx.delete(paymentAccounts).where(eq(paymentAccounts.id, accountId));
    return true;
  });
}

export async function markAccountVerified(id: string, mode: 'live' | 'test', db: DbOrTx = getDb()): Promise<void> {
  await db.update(paymentAccounts).set({ verifiedAt: new Date(), mode, updatedAt: new Date() }).where(eq(paymentAccounts.id, id));
}

export async function touchWebhook(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(paymentAccounts).set({ lastWebhookAt: new Date() }).where(eq(paymentAccounts.id, id));
}
