import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  emcrAccessRequests,
  emcrAccountDependents,
  emcrAccounts,
  healthSummaryShareLinks,
  patients,
  patientTenants,
  tenants,
} from '@/lib/db/schema';
import {
  anyEmcrDependentLink,
  bumpEmcrAccountSessionVersion,
  clearEmcrAccountPassword,
  emcrAccountSessionRow,
  emcrAccountsManaging,
  emcrLoginIdsLike,
  ensureEmcrAccountByPhone,
  ensureEmcrAccountForSelf,
  findEmcrAccount,
  findEmcrAccountWithPassword,
  markEmcrTermsAccepted,
  pendingEmcrAccessRequests,
  removeEmcrDependents,
  saveEmcrAccountPassword,
  setEmcrLoginIdIfNone,
} from '@/lib/data/emcr-accounts';
import { accountAccess, attachSelf, ensureAccountForSession, forgetAccountCache, listAccountDependents } from '@/lib/emcr/account';
import { ensureLoginId } from '@/lib/emcr/login-id';
import { resetDb } from './db';

const db = () => getDb();
const PHONE = '+639171234567';

async function tenant(name: string, locationCode?: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name, subdomain: name, displayName: `${name} clinic`, locationCode });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName: 'Juan',
    lastName: 'Dela Cruz',
    dateOfBirth: new Date('1990-04-25T00:00:00Z'),
    sex: 'male',
    phone: '09171234567',
    ...extra,
  });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

const accountRow = async (id: string) => (await db().select().from(emcrAccounts).where(eq(emcrAccounts.id, id)))[0];

beforeEach(async () => {
  await resetDb();
  forgetAccountCache();
});
afterAll(closeDb);

describe('creating and reading accounts', () => {
  it('one account per phone even when two first sign-ins race; absent fields are left out', async () => {
    const [a, b] = await Promise.all([ensureEmcrAccountByPhone(PHONE), ensureEmcrAccountByPhone(PHONE)]);
    expect(a._id).toBe(b._id);
    expect(a).toEqual({ _id: a._id, phone: PHONE, dependents: [], sessionVersion: 0 });
    expect(await db().select().from(emcrAccounts)).toHaveLength(1);
  });

  it('one account per holder record; lookups by phone, login ID and record', async () => {
    const self = await patient([]);
    const [a, b] = await Promise.all([ensureEmcrAccountForSelf(self), ensureEmcrAccountForSelf(self)]);
    expect(a!._id).toBe(b!._id);
    expect(a!.selfPatientId).toBe(self);
    expect(a!.phone).toBeUndefined();

    await db().update(emcrAccounts).set({ loginId: 'qc01.jdc.19900425', phone: PHONE });
    expect((await findEmcrAccount({ loginId: 'qc01.jdc.19900425' }))?._id).toBe(a!._id);
    expect((await findEmcrAccount({ phone: PHONE }))?._id).toBe(a!._id);
    expect((await findEmcrAccount({ selfPatientIds: [newId(), self] }))?._id).toBe(a!._id);
    expect(await findEmcrAccount({ selfPatientIds: [] })).toBeNull();
    expect(await findEmcrAccount({ id: 'nope' })).toBeNull();
  });

  it('reads activation and dependents in order', async () => {
    const t = await tenant('a');
    const [kid1, kid2] = [await patient([t]), await patient([t])];
    const account = await ensureEmcrAccountByPhone(PHONE);
    const expires = new Date('2027-06-01T00:00:00Z');
    await db().update(emcrAccounts).set({ activationPlan: 'basic', activationExpiresAt: expires, activationRemindersSent: ['30'] });
    await db().insert(emcrAccountDependents).values([
      { accountId: account._id, position: 1, patientId: kid2, source: 'phone_dob' },
      { accountId: account._id, position: 0, patientId: kid1, source: 'clinic', tenantId: t, relationship: 'child' },
    ]);
    const read = await findEmcrAccount({ id: account._id });
    expect(read?.activation).toEqual({ plan: 'basic', expiresAt: expires, remindersSent: ['30'] });
    expect(read?.dependents).toEqual([
      { patientId: kid1, source: 'clinic', tenantId: t, relationship: 'child', addedAt: expect.any(Date) },
      { patientId: kid2, source: 'phone_dob', addedAt: expect.any(Date) },
    ]);
  });

  it('keeps the first terms acceptance', async () => {
    const account = await ensureEmcrAccountByPhone(PHONE);
    await markEmcrTermsAccepted(account._id);
    const first = (await accountRow(account._id)).termsAcceptedAt;
    expect(first).toBeInstanceOf(Date);
    await new Promise((r) => setTimeout(r, 5));
    await markEmcrTermsAccepted(account._id);
    expect((await accountRow(account._id)).termsAcceptedAt).toEqual(first);
  });
});

describe('passwords and sessions', () => {
  it('saves a password, reports whether there was one, and handles the clinic tie', async () => {
    const t = await tenant('a');
    const account = await ensureEmcrAccountByPhone(PHONE);
    expect(await saveEmcrAccountPassword(account._id, { hash: 'h1', by: 'staff', tenant: t })).toBe(false);
    expect(await accountRow(account._id)).toMatchObject({ password: 'h1', passwordSetBy: 'staff', mustChangePassword: true, passwordTenantId: t });

    expect(await saveEmcrAccountPassword(account._id, { hash: 'h2', by: 'user', tenant: 'keep' })).toBe(true);
    expect(await accountRow(account._id)).toMatchObject({ password: 'h2', passwordSetBy: 'user', mustChangePassword: false, passwordTenantId: t });
    await saveEmcrAccountPassword(account._id, { hash: 'h3', by: 'user', tenant: null });
    expect((await accountRow(account._id)).passwordTenantId).toBeNull();

    expect(await findEmcrAccountWithPassword({ phone: PHONE })).toMatchObject({ password: 'h3', account: { _id: account._id } });
    await clearEmcrAccountPassword(account._id);
    expect(await accountRow(account._id)).toMatchObject({ password: null, passwordSetAt: null, passwordSetBy: null, mustChangePassword: null });
    expect(await saveEmcrAccountPassword(newId(), { hash: 'x', by: 'user', tenant: 'keep' })).toBe(false);
  });

  it('a bump raises the version and ends the live share links made through the account only', async () => {
    const holder = await patient([]);
    const account = await ensureEmcrAccountByPhone(PHONE);
    const other = await ensureEmcrAccountByPhone('+639180000000');
    const later = new Date(Date.now() + 86_400_000);
    await db().insert(healthSummaryShareLinks).values([
      { tokenHash: 'live', patientId: holder, accountId: account._id, expiresAt: later },
      { tokenHash: 'expired', patientId: holder, accountId: account._id, expiresAt: new Date(Date.now() - 60_000) },
      { tokenHash: 'other', patientId: holder, accountId: other._id, expiresAt: later },
    ]);
    expect(await bumpEmcrAccountSessionVersion(account._id)).toBe(1);
    expect(await emcrAccountSessionRow(account._id)).toMatchObject({ sessionVersion: 1 });
    const links = await db().select().from(healthSummaryShareLinks).orderBy(asc(healthSummaryShareLinks.tokenHash));
    expect(links.map((l) => [l.tokenHash, !!l.revokedAt])).toEqual([
      ['expired', false],
      ['live', true],
      ['other', false],
    ]);
    expect(await bumpEmcrAccountSessionVersion(newId())).toBe(0);
    expect(await emcrAccountSessionRow('nope')).toBeNull();
  });
});

describe('login IDs', () => {
  it('lists taken IDs of a base, and sets one only on an account without', async () => {
    const a = await ensureEmcrAccountByPhone(PHONE);
    const b = await ensureEmcrAccountByPhone('+639180000000');
    const c = await ensureEmcrAccountByPhone('+639190000000');
    await db().update(emcrAccounts).set({ loginId: 'qc01.jdc.19900425' }).where(eq(emcrAccounts.id, a._id));
    await db().update(emcrAccounts).set({ loginId: 'qc01.jdc.19900425.2' }).where(eq(emcrAccounts.id, b._id));
    expect((await emcrLoginIdsLike('qc01.jdc.19900425')).sort()).toEqual(['qc01.jdc.19900425', 'qc01.jdc.19900425.2']);
    expect(await emcrLoginIdsLike('qc01.jdc.1990042')).toEqual([]);

    expect(await setEmcrLoginIdIfNone(a._id, 'other')).toBe(false);
    await expect(setEmcrLoginIdIfNone(c._id, 'qc01.jdc.19900425')).rejects.toThrow();
    expect(await setEmcrLoginIdIfNone(c._id, 'qc01.jdc.19900425.3')).toBe(true);
  });

  it('ensureLoginId builds the ID from the preferred clinic, then the next free one', async () => {
    const plain = await tenant('a');
    const coded = await tenant('b', 'qc01');
    const self = await patient([plain, coded]);
    const account = await ensureEmcrAccountForSelf(self);
    const taken = await ensureEmcrAccountByPhone('+639180000000');
    await db().update(emcrAccounts).set({ loginId: 'qc01.jdc.19900425' }).where(eq(emcrAccounts.id, taken._id));

    expect(await ensureLoginId(account!._id)).toBe('qc01.jdc.19900425.2');
    expect(await ensureLoginId(account!._id)).toBe('qc01.jdc.19900425.2');
    expect(await ensureLoginId(taken._id)).toBe('qc01.jdc.19900425');
  });
});

describe('dependents and merging', () => {
  it('finds enabled managers, removes links, and counts pending requests', async () => {
    const t = await tenant('a');
    const kid = await patient([t], { dateOfBirth: new Date('2016-01-01') });
    const manager = await ensureEmcrAccountByPhone(PHONE);
    const disabled = await ensureEmcrAccountByPhone('+639180000000');
    await db().update(emcrAccounts).set({ disabled: true }).where(eq(emcrAccounts.id, disabled._id));
    await db().insert(emcrAccountDependents).values([
      { accountId: manager._id, position: 0, patientId: kid, source: 'phone_dob' },
      { accountId: disabled._id, position: 0, patientId: kid, source: 'phone_dob' },
    ]);
    expect((await emcrAccountsManaging([kid], 20)).map((a) => a._id)).toEqual([manager._id]);
    expect(await anyEmcrDependentLink([kid])).toBe(true);

    expect(await accountAccess(manager._id, kid)).toEqual({});
    const listed = await listAccountDependents((await findEmcrAccount({ id: manager._id }))!);
    expect(listed).toMatchObject([{ id: kid, source: 'phone', clinics: ['a clinic'], accessEndsAt: '2034-01-01' }]);

    expect(await removeEmcrDependents(manager._id, [kid, newId()])).toBe(1);
    expect(await removeEmcrDependents(manager._id, [kid])).toBe(0);

    await db().insert(emcrAccessRequests).values([
      { kind: 'access', tenantId: t, accountId: manager._id, firstName: 'A' },
      { kind: 'access', tenantId: t, accountId: manager._id, firstName: 'B', status: 'approved' },
    ]);
    expect(await pendingEmcrAccessRequests(manager._id)).toBe(1);
  });

  it('attachSelf folds a password-made account into the phone account, keeping the later activation', async () => {
    const t = await tenant('a');
    const self = await patient([t]);
    const kid = await patient([t], { dateOfBirth: new Date('2016-01-01') });
    const holder = await patient([]);
    const phoneAccount = await ensureEmcrAccountByPhone(PHONE);
    const older = await ensureEmcrAccountForSelf(self);
    await db().insert(emcrAccountDependents).values([
      { accountId: phoneAccount._id, position: 0, patientId: holder, source: 'clinic', tenantId: t },
      { accountId: older!._id, position: 0, patientId: kid, source: 'phone_dob' },
    ]);
    const expires = new Date(Date.now() + 200 * 86_400_000);
    const entry = { source: 'code' as const, plan: 'basic' as const, days: 365, expiresAt: expires.toISOString(), at: new Date().toISOString() };
    await db()
      .update(emcrAccounts)
      .set({ activationPlan: 'basic', activationExpiresAt: expires, activationHistory: [entry] })
      .where(eq(emcrAccounts.id, older!._id));
    await db().insert(emcrAccessRequests).values({ kind: 'access', tenantId: t, accountId: older!._id, firstName: 'A' });
    await db().insert(healthSummaryShareLinks).values({ tokenHash: 't', patientId: self, accountId: older!._id, expiresAt: expires });

    await attachSelf(phoneAccount._id, self);

    expect(await accountRow(older!._id)).toBeUndefined();
    const merged = await findEmcrAccount({ id: phoneAccount._id });
    expect(merged).toMatchObject({ selfPatientId: self, activation: { plan: 'basic', expiresAt: expires } });
    expect(merged?.dependents?.map((d) => d.patientId)).toEqual([holder, kid]);
    expect((await accountRow(phoneAccount._id)).activationHistory).toEqual([entry]);
    expect((await db().select().from(emcrAccessRequests))[0].accountId).toBe(phoneAccount._id);
    expect((await db().select().from(healthSummaryShareLinks))[0].accountId).toBe(phoneAccount._id);
  });

  it('attachSelf on its own sets the holder; ensureAccountForSession makes one for a password sign-in', async () => {
    const self = await patient([]);
    const account = await ensureEmcrAccountByPhone(PHONE);
    await attachSelf(account._id, self);
    expect((await findEmcrAccount({ id: account._id }))?.selfPatientId).toBe(self);

    const other = await patient([], { firstName: 'Ana' });
    const made = await ensureAccountForSession({ patientId: other });
    expect(made?.selfPatientId).toBe(other);
    expect((await ensureAccountForSession({ patientId: other }))?._id).toBe(made?._id);
    expect(await ensureAccountForSession({ patientId: newId(), rel: 'guardian' })).toBeNull();
  });
});
