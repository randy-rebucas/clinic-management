import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { mobileDevices, patients, roles, tenants, users } from '@/lib/db/schema';
import {
  clearPushTokens,
  patientDevicePrefs,
  patientPushTokens,
  registerPatientDevice,
  registerUserDevice,
  revokePatientDevice,
  revokePatientDevices,
  revokeUserDevice,
  setPatientDevicePrefs,
  userPushTokens,
} from '@/lib/data/devices';
import {
  countLiveShareLinks,
  insertShareLink,
  listShareLinksSince,
  noteShareLinkOpened,
  revokeOwnShareLink,
  revokeShareLinksOfPatient,
  shareLinkByTokenHash,
} from '@/lib/data/share-links';
import { resetDb } from './db';

const db = () => getDb();

async function patient() {
  const id = newId();
  await db().insert(patients).values({ id, firstName: 'Ana', lastName: 'Reyes', phone: '09170000000', dateOfBirth: new Date('1990-01-01T00:00:00Z'), sex: 'female' });
  return id;
}

async function tenant() {
  const id = newId();
  await db().insert(tenants).values({ id, name: id, subdomain: `t${id.slice(-8)}` });
  return id;
}

async function user(tenantId: string) {
  const [role] = await db().insert(roles).values({ id: newId(), name: 'doctor', displayName: 'Doctor', tenantId }).onConflictDoNothing().returning();
  const roleId = role?.id ?? (await db().select().from(roles).where(eq(roles.tenantId, tenantId)))[0].id;
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId, name: 'Rep', email: `${id}@x.dev`, password: 'x' });
  return id;
}

const device = async (id: string) => (await db().select().from(mobileDevices).where(eq(mobileDevices.id, id)))[0];

beforeEach(resetDb);
afterAll(closeDb);

const pushTokens = async (...args: Parameters<typeof patientPushTokens>) => (await patientPushTokens(...args)).map((d) => d.token);

describe('patient devices', () => {
  it('registers once per device, revoking other patients and older ids of the same token', async () => {
    const t = await tenant();
    const ana = await patient();
    const ben = await patient();
    const bens = await registerPatientDevice(ben, { deviceId: 'phone-1', platform: 'android', pushToken: 'ExponentPushToken[a]', tenantId: null });
    const anaOld = await registerPatientDevice(ana, { deviceId: 'old-install', platform: 'ios', pushToken: 'ExponentPushToken[b]', tenantId: null });

    const first = await registerPatientDevice(ana, { deviceId: 'phone-1', platform: 'android', pushToken: 'ExponentPushToken[b]', appVersion: '1.2', tenantId: t });
    expect(first).toMatchObject({ patientId: ana, deviceId: 'phone-1', pushToken: 'ExponentPushToken[b]', appVersion: '1.2', tenantId: t, revokedAt: null });
    expect(await device(bens.id)).toMatchObject({ pushToken: null, revokedAt: expect.any(Date) });
    expect(await device(anaOld.id)).toMatchObject({ pushToken: null, revokedAt: expect.any(Date) });

    // Registering again without a token keeps the stored one and updates in place.
    const again = await registerPatientDevice(ana, { deviceId: 'phone-1', platform: 'android', tenantId: null });
    expect(again).toMatchObject({ id: first.id, pushToken: 'ExponentPushToken[b]', appVersion: '1.2', tenantId: null });

    expect(await revokePatientDevice(ana, 'phone-1')).toBe(true);
    expect(await revokePatientDevice(ana, 'nope')).toBe(false);
    expect(await device(first.id)).toMatchObject({ pushToken: null, revokedAt: expect.any(Date) });
    // Coming back un-revokes it.
    expect(await registerPatientDevice(ana, { deviceId: 'phone-1', platform: 'android', pushToken: 'ExponentPushToken[c]', tenantId: null })).toMatchObject({ id: first.id, revokedAt: null });
  });

  it('keeps per-device push preferences and picks the tokens to push to', async () => {
    const t = await tenant();
    const other = await tenant();
    const ana = await patient();
    await registerPatientDevice(ana, { deviceId: 'free', platform: 'ios', pushToken: 'ExponentPushToken[free]', tenantId: null });
    await registerPatientDevice(ana, { deviceId: 'scoped', platform: 'ios', pushToken: 'ExponentPushToken[scoped]', tenantId: t });
    await registerPatientDevice(ana, { deviceId: 'elsewhere', platform: 'ios', pushToken: 'ExponentPushToken[else]', tenantId: other });

    expect(await patientDevicePrefs(ana, 'free')).toEqual({ appointments: true, labResults: true, queue: true, messages: true, billing: true, prescriptions: true, followUps: true });
    expect(await setPatientDevicePrefs(ana, 'free', { labResults: false })).toMatchObject({ labResults: false, queue: true });
    expect(await setPatientDevicePrefs(ana, 'free', { queue: false })).toMatchObject({ labResults: false, queue: false });
    expect(await setPatientDevicePrefs(ana, 'gone', { queue: false })).toBeNull();
    expect(await patientDevicePrefs(ana, 'gone')).toBeNull();

    expect((await pushTokens([ana], null, null)).sort()).toEqual(['ExponentPushToken[free]']);
    expect((await pushTokens([ana.toUpperCase()], t, null)).sort()).toEqual(['ExponentPushToken[free]', 'ExponentPushToken[scoped]']);
    expect(await pushTokens([ana], t, 'labResults')).toEqual(['ExponentPushToken[scoped]']);
    expect(await pushTokens([ana], t, 'appointments')).toHaveLength(2);
    expect(await pushTokens(['junk'], t, null)).toEqual([]);

    await clearPushTokens(['ExponentPushToken[scoped]']);
    expect(await pushTokens([ana], t, null)).toEqual(['ExponentPushToken[free]']);

    await revokePatientDevices(ana, 'free');
    expect(await pushTokens([ana], other, null)).toEqual(['ExponentPushToken[free]']);
    await revokePatientDevices(ana);
    expect(await pushTokens([ana], other, null)).toEqual([]);
  });
});

describe('staff devices', () => {
  it('moves a phone between logins and only pushes to recently seen ones', async () => {
    const t = await tenant();
    const rep = await user(t);
    const other = await user(t);
    const ana = await patient();
    const patientsPhone = await registerPatientDevice(ana, { deviceId: 'shared', platform: 'android', pushToken: 'ExponentPushToken[p]', tenantId: null });
    const others = await registerUserDevice(other, { deviceId: 'shared', platform: 'android', pushToken: 'ExponentPushToken[o]', tenantId: t });
    const reinstall = await registerUserDevice(other, { deviceId: 'older', platform: 'android', pushToken: 'ExponentPushToken[r]', tenantId: t });

    const mine = await registerUserDevice(rep, { deviceId: 'shared', platform: 'android', pushToken: 'ExponentPushToken[r]', tenantId: t });
    expect(mine).toMatchObject({ userId: rep, patientId: null, tenantId: t, pushToken: 'ExponentPushToken[r]' });
    expect(await device(others.id)).toBeUndefined(); // the other login's registration of this phone
    expect(await device(reinstall.id)).toBeUndefined(); // the same token under another login
    expect(await device(patientsPhone.id)).toMatchObject({ patientId: ana }); // a patient's row isn't touched

    const again = await registerUserDevice(rep, { deviceId: 'shared', platform: 'ios', tenantId: null });
    expect(again).toMatchObject({ id: mine.id, platform: 'ios', pushToken: 'ExponentPushToken[r]', tenantId: t });

    expect(await userPushTokens(rep, new Date(Date.now() - 60_000), null)).toEqual(['ExponentPushToken[r]']);
    expect(await userPushTokens(rep, new Date(Date.now() + 60_000), null)).toEqual([]);
    expect(await revokeUserDevice(rep, 'shared')).toBe(true);
    expect(await revokeUserDevice(rep, 'shared-2')).toBe(false);
    expect(await userPushTokens(rep, new Date(0), null)).toEqual([]);
  });
});

describe('share links', () => {
  it('creates, lists, opens and revokes links', async () => {
    const ana = await patient();
    const kid = await patient();
    const now = new Date('2026-06-01T00:00:00Z');
    const day = 86_400_000;
    const a = await insertShareLink({ tokenHash: 'h1', patientId: ana, label: 'Dr. S', expiresAt: new Date(now.getTime() + day) });
    expect(a).toMatchObject({ patient: ana, label: 'Dr. S', accessCount: 0, revokedAt: null, lastAccessedAt: null });
    expect(a).not.toHaveProperty('tokenHash');
    expect(a).not.toHaveProperty('tid');
    const forKid = await insertShareLink({ tokenHash: 'h2', patientId: kid, sharedById: ana, expiresAt: new Date(now.getTime() + day) });
    expect(forKid).toMatchObject({ patient: kid, sharedBy: ana });
    await insertShareLink({ tokenHash: 'h3', patientId: ana, expiresAt: new Date(now.getTime() - 200 * day) });

    expect(await countLiveShareLinks(ana, now)).toBe(1);
    expect((await listShareLinksSince(ana, new Date(now.getTime() - 90 * day), 50)).map((l) => l._id)).toEqual([a._id]);
    expect(await shareLinkByTokenHash('h1')).toMatchObject({ _id: a._id });
    expect(await shareLinkByTokenHash('nope')).toBeNull();

    await noteShareLinkOpened(a._id, now);
    await noteShareLinkOpened(a._id, now);
    expect(await shareLinkByTokenHash('h1')).toMatchObject({ accessCount: 2, lastAccessedAt: now });

    expect(await revokeOwnShareLink(kid, a._id, now)).toBeNull();
    expect(await revokeOwnShareLink(ana, a._id, now)).toMatchObject({ changed: true, link: { revokedAt: now } });
    expect(await revokeOwnShareLink(ana, a._id, now)).toMatchObject({ changed: false });
    expect(await countLiveShareLinks(ana, now)).toBe(0);

    // Revoking all of Ana's access also ends the link she made for her child.
    await revokeShareLinksOfPatient(ana, now);
    expect(await shareLinkByTokenHash('h2')).toMatchObject({ revokedAt: now });
  });
});
