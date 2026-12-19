import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { patients, patientTenants, tenants } from '@/lib/db/schema';
import {
  activePatientsOnPhone,
  addRevokedPatientToken,
  bumpPatientSessionVersion,
  clearPatientLoginQr,
  clinicPatientCredentials,
  emailUsedForLoginByOther,
  findActivePatientOnPhone,
  findMinorByPhone,
  findOwnPhonePatient,
  getSignInPatient,
  getSignInPatientWithPassword,
  linkCandidates,
  passwordCandidates,
  patientSessionState,
  redeemPatientLoginQrHash,
  setLoginGroup,
  setPatientLoginQr,
  setPatientPassword,
} from '@/lib/data/patient-auth';
import { getPatientRecord } from '@/lib/data/patients';
import { phoneVariants } from '@/app/api/patients/auth/shared';
import { resetDb } from './db';

const db = () => getDb();
const PHONE = '+639171234567';
const V = phoneVariants(PHONE);

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain, displayName: subdomain });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName: 'Ana',
    lastName: 'Cruz',
    dateOfBirth: new Date('1990-05-01T00:00:00Z'),
    sex: 'female',
    phone: '09171234567',
    ...extra,
  });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

const row = async (id: string) => (await db().select().from(patients).where(eq(patients.id, id)))[0];

beforeEach(resetDb);
afterAll(closeDb);

describe('finding the record a phone code opens', () => {
  it('prefers a clinic-made record on its own phone, then the newest; skips inactive ones and other clinics', async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const self = await patient([a], { selfRegistered: true, updatedAt: new Date('2026-12-01') });
    const clinicMade = await patient([a], { updatedAt: new Date('2026-01-01') });
    await patient([a], { active: false, updatedAt: new Date('2026-12-05') });
    const atB = await patient([b], { phone: '639171234567', updatedAt: new Date('2025-01-01') });

    expect((await findOwnPhonePatient(V))?._id).toBe(clinicMade);
    expect((await findOwnPhonePatient(V, a))?._id).toBe(clinicMade);
    expect((await findOwnPhonePatient(V, b))?._id).toBe(atB);
    await db().delete(patients).where(eq(patients.id, clinicMade));
    expect((await findOwnPhonePatient(V, a))?._id).toBe(self);
    expect(await findOwnPhonePatient(['09990000000'])).toBeNull();
  });

  it("reaches a minor through a contact number, and checks a code's record against the number", async () => {
    const a = await tenant('m');
    const child = await patient([a], { phone: '', contactsPhone: '09171234567', dateOfBirth: new Date('2018-01-01') });
    const adult = await patient([a], { phone: '', contactsPhone: '09171234567', updatedAt: new Date('2030-01-01') });
    expect((await findMinorByPhone(V, new Date('2008-01-01')))?._id).toBe(child);

    expect((await findActivePatientOnPhone(child, V))?._id).toBe(child);
    expect(await findActivePatientOnPhone(child, ['09990000000'])).toBeNull();
    expect(await findActivePatientOnPhone(child, V, await tenant('other'))).toBeNull();
    expect((await activePatientsOnPhone(V, 10)).map((p) => p._id)).toEqual([adult, child]);

    const loaded = (await getSignInPatient(child))!;
    expect(loaded).toMatchObject({ _id: child, active: true, sessionVersion: 0, tenantIds: [a], accountId: null });
    expect(loaded).not.toHaveProperty('password');
  });
});

describe('passwords', () => {
  it('lists records with this email and a password, active first, and tells who else uses an email', async () => {
    const a = await tenant('p');
    const old = await patient([a], { email: 'p@x.dev', password: 'h1', updatedAt: new Date('2020-01-01') });
    const inactive = await patient([a], { email: 'p@x.dev', password: 'h2', active: false, updatedAt: new Date('2030-01-01') });
    const recent = await patient([a], { email: 'p@x.dev', password: 'h3', passwordTenantId: a, updatedAt: new Date('2026-01-01') });
    await patient([a], { email: 'p@x.dev', password: '' });

    const rows = await passwordCandidates('p@x.dev', 5);
    expect(rows.map((r) => r._id)).toEqual([recent, old, inactive]);
    expect(rows[0]).toMatchObject({ password: 'h3', passwordTenantId: a });
    expect(await passwordCandidates('p@x.dev', 5, await tenant('q'))).toEqual([]);

    expect(await emailUsedForLoginByOther('p@x.dev', recent)).toBe(true);
    const lone = await patient([a], { email: 'lone@x.dev', password: 'h' });
    expect(await emailUsedForLoginByOther('lone@x.dev', lone)).toBe(false);
  });

  it("stores a password with, without or keeping the staff clinic's tie", async () => {
    const a = await tenant('s');
    const id = await patient([a]);
    expect(await clinicPatientCredentials(a, id)).toEqual({ active: true, email: null, hasPassword: false });

    await setPatientPassword(id, { hash: 'staff', email: 'new@x.dev', passwordTenantId: a });
    expect(await row(id)).toMatchObject({ password: 'staff', email: 'new@x.dev', passwordTenantId: a });
    await setPatientPassword(id, { hash: 'mine', passwordTenantId: 'keep' });
    expect(await row(id)).toMatchObject({ password: 'mine', email: 'new@x.dev', passwordTenantId: a });
    await setPatientPassword(id, { hash: 'proven', passwordTenantId: null });
    expect(await row(id)).toMatchObject({ password: 'proven', passwordTenantId: null });

    expect((await getSignInPatientWithPassword(id))?.password).toBe('proven');
    expect(await clinicPatientCredentials(a, id)).toEqual({ active: true, email: 'new@x.dev', hasPassword: true });
    expect(await clinicPatientCredentials(await tenant('t'), id)).toBeNull();
  });
});

describe('login QR', () => {
  it('works once, hands back its clinic, and not after expiry or on an inactive record', async () => {
    const a = await tenant('qr');
    const id = await patient([a]);
    await setPatientLoginQr(id, { hash: 'h1', expiresAt: new Date(Date.now() + 60_000), tenantId: a });
    const first = await redeemPatientLoginQrHash('h1');
    expect(first).toMatchObject({ tid: a, patient: { _id: id } });
    expect(await redeemPatientLoginQrHash('h1')).toBeNull();
    expect(await row(id)).toMatchObject({ loginQrTokenHash: null, loginQrTokenExpiry: null, loginQrTenantId: null });

    await setPatientLoginQr(id, { hash: 'h2', expiresAt: new Date(Date.now() + 60_000), tenantId: null });
    expect((await redeemPatientLoginQrHash('h2'))?.tid).toBeNull();

    await setPatientLoginQr(id, { hash: 'h3', expiresAt: new Date(Date.now() - 60_000), tenantId: null });
    expect(await redeemPatientLoginQrHash('h3')).toBeNull();

    await setPatientLoginQr(id, { hash: 'h4', expiresAt: new Date(Date.now() + 60_000), tenantId: null });
    await db().update(patients).set({ active: false }).where(eq(patients.id, id));
    expect(await redeemPatientLoginQrHash('h4')).toBeNull();
    await clearPatientLoginQr(id);
    expect((await row(id)).loginQrTokenHash).toBeNull();
  });

  it('two scans at once: only one signs in', async () => {
    const id = await patient([await tenant('race')]);
    await setPatientLoginQr(id, { hash: 'race', expiresAt: new Date(Date.now() + 60_000), tenantId: null });
    const results = await Promise.all([redeemPatientLoginQrHash('race'), redeemPatientLoginQrHash('race')]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe('sessions', () => {
  it('bumps the version, and keeps signed-out tokens until they would have expired', async () => {
    const id = await patient([await tenant('ss')]);
    expect(await patientSessionState(id)).toEqual({ active: true, sessionVersion: 0, revoked: [] });
    expect(await bumpPatientSessionVersion(id)).toBe(1);
    expect(await bumpPatientSessionVersion(newId())).toBe(0);

    await db().update(patients).set({ revokedSessions: [{ jti: 'old', exp: new Date(Date.now() - 60_000).toISOString() }] }).where(eq(patients.id, id));
    await addRevokedPatientToken(id, 'a', new Date(Date.now() + 60_000));
    await addRevokedPatientToken(id, 'b', new Date(Date.now() + 60_000));
    expect(await patientSessionState(id)).toEqual({ active: true, sessionVersion: 1, revoked: ['a', 'b'] });
    expect(await patientSessionState(newId())).toBeNull();
  });
});

describe('records of one person', () => {
  it('finds candidates on the own phone only, and merges groups', async () => {
    const a = await tenant('la');
    const self = await patient([a]);
    const other = await patient([a]);
    await patient([a], { phone: '', contactsPhone: '09171234567' });
    await patient([a], { selfRegistered: true });
    await patient([a], { active: false });
    expect((await linkCandidates(self, V, 20)).map((c) => c._id)).toEqual([other]);

    const grouped = await patient([a], { phone: '09990000000', accountId: other });
    await setLoginGroup(self, [self, other], [other]);
    for (const id of [self, other, grouped]) expect((await row(id)).accountId).toBe(self);
  });

  it("reads a patient's own record without a clinic", async () => {
    const a = await tenant('own');
    const id = await patient([a], { addressCity: 'Cebu' });
    expect(await getPatientRecord(id)).toMatchObject({ _id: id, address: { city: 'Cebu' }, tenantIds: [a] });
    expect(await getPatientRecord(newId())).toBeNull();
  });
});
