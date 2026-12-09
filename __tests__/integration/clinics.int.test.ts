import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';

vi.mock('@/lib/email', () => ({
  isEmailConfigured: () => false,
  sendEmail: vi.fn(),
  generateSetPasswordEmail: vi.fn(() => ({ subject: '', html: '', text: '' })),
}));

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { pgError } from '@/lib/db/errors';
import { admins, permissions, rolePermissions, roles, settings, tenants, users } from '@/lib/db/schema';
import {
  addDisplayAdFile,
  displayAdBytes,
  ensureSettings,
  findSettings,
  findSettingsMany,
  getRepVisitSettingsRaw,
  listRepBookableSettings,
  removeDisplayAdFiles,
  saveRepVisitSettings,
  updateSettings,
} from '@/lib/data/settings';
import { getTenantZoneAndCode, setTenantLocationCode, setTenantTimezone, subdomainTaken } from '@/lib/data/tenants';
import { CLINIC_ROLES, createClinic, emailHasAccount, type NewClinic } from '@/lib/data/clinics';
import { clearSettingsCache, getSettings } from '@/lib/settings';
import { DEFAULT_REP_VISIT_SETTINGS } from '@/lib/rep-visit-rules';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain, settings: { timezone: 'Asia/Manila', currency: 'PHP' } });
  return id;
}

const hours = { slotMinutes: 15, maxAdvanceDays: 30, windows: [{ day: 1, start: '09:00', end: '11:00' }], instructions: 'Lobby' };

beforeEach(() => {
  clearSettingsCache();
  return resetDb();
});
afterAll(closeDb);

describe('settings', () => {
  it('is created once from the column defaults, in the Mongo document shape', async () => {
    const t = await tenant('s1');
    expect(await findSettings(t)).toBeNull();
    const [a, b] = await Promise.all([ensureSettings(t), ensureSettings(t)]);
    expect(a._id).toBe(b._id);
    expect(a).toMatchObject({
      tenantId: t,
      clinicName: 'MyClinicSoft',
      billingSettings: { currency: 'PHP', invoicePrefix: 'INV' },
      queueSettings: { enableQueue: true, displayAdFiles: [] },
      automationSettings: { autoQueueOptimization: false },
    });
    expect(a).not.toHaveProperty('id');
    // A new row carries the column default; Mongo had no repVisitSettings yet. Both normalise
    // to DEFAULT_REP_VISIT_SETTINGS.
    expect(a.repVisitSettings).toEqual(DEFAULT_REP_VISIT_SETTINGS);
    expect(a).not.toHaveProperty('repVisitEnabled');
    expect(await ensureSettings(t, { clinicName: 'ignored' })).toMatchObject({ clinicName: 'MyClinicSoft' });
  });

  it('getSettings lets defaults fill sections the row lacks (null)', async () => {
    const t = await tenant('s2');
    await db().insert(settings).values({ id: newId(), tenantId: t, clinicName: 'Copied', queueSettings: null, displaySettings: null });
    const s = await getSettings(t);
    expect(s).toMatchObject({ clinicName: 'Copied', displaySettings: { theme: 'light' }, queueSettings: { enableQueue: true } });
    // The tenant-less legacy row is its own.
    expect((await getSettings(null))._id).not.toBe(s._id);
  });

  it('merges a partial section, replaces plain fields, and refuses a save over a newer one', async () => {
    const t = await tenant('s3');
    const before = await ensureSettings(t);
    const v1 = await updateSettings(t, { clinicName: 'Sunrise', billingSettings: { taxRate: 12 }, businessHours: [] }, { unchangedSince: before.updatedAt });
    expect(v1).toBeInstanceOf(Date);
    const after = (await findSettings(t))!;
    expect(after).toMatchObject({ clinicName: 'Sunrise', businessHours: [], billingSettings: { taxRate: 12, currency: 'PHP', invoicePrefix: 'INV' } });

    // Saved from the old version: refused, nothing written.
    expect(await updateSettings(t, { clinicName: 'Stale' }, { unchangedSince: before.updatedAt })).toBeNull();
    expect((await findSettings(t))!.clinicName).toBe('Sunrise');
    // From the version the save returned (milliseconds, as the page holds it): accepted.
    expect(await updateSettings(t, { automationSettings: { autoDailyReports: false } }, { unchangedSince: new Date(v1!.toISOString()) })).toBeInstanceOf(Date);
    expect((await findSettings(t))!.automationSettings).toMatchObject({ autoDailyReports: false, autoBirthdayGreetings: true });
    expect(await updateSettings(await tenant('none'), { clinicName: 'x' })).toBeNull();
  });

  it('records ad files apart from the settings version, scoped to the clinic', async () => {
    const t = await tenant('ads');
    const other = await tenant('ads2');
    const { updatedAt } = await ensureSettings(t);
    await ensureSettings(other);
    await addDisplayAdFile(t, { url: 'https://x/a.png', bytes: 1000 });
    await addDisplayAdFile(t, { url: 'https://x/b.png', bytes: 500.4 });
    await addDisplayAdFile(other, { url: 'https://x/a.png', bytes: 7 });
    expect(await displayAdBytes(t)).toBe(1500);
    const s = (await findSettings(t))!;
    expect(s.updatedAt).toEqual(updatedAt);
    expect(s.queueSettings.displayAdFiles.map((f: { url: string }) => f.url)).toEqual(['https://x/a.png', 'https://x/b.png']);

    await removeDisplayAdFiles(t, ['https://x/a.png']);
    expect(await displayAdBytes(t)).toBe(500);
    expect(await displayAdBytes(other)).toBe(7);
    expect(await addDisplayAdFile(await tenant('nosettings'), { url: 'u', bytes: 1 })).toBe(false);
    expect((await findSettingsMany([t, other, 'bad'])).size).toBe(2);
  });

  it('saves rep visiting hours split across columns, and lists bookable clinics', async () => {
    const linked = await tenant('rv1');
    const open = await tenant('rv2');
    const closed = await tenant('rv3');
    const off = await tenant('rv4');
    expect(await getRepVisitSettingsRaw(linked)).toBeUndefined();
    await db().insert(settings).values({ id: newId(), tenantId: closed, repVisitSettings: null });
    expect(await getRepVisitSettingsRaw(closed)).toBeUndefined(); // copied from a Mongo doc without it
    await saveRepVisitSettings(linked, { enabled: true, openToAllReps: false, ...hours }); // no settings row yet
    await saveRepVisitSettings(open, { enabled: true, openToAllReps: true, ...hours });
    await saveRepVisitSettings(closed, { enabled: true, openToAllReps: false, ...hours });
    await saveRepVisitSettings(off, { enabled: false, openToAllReps: true, ...hours });
    expect(await getRepVisitSettingsRaw(linked)).toEqual({ enabled: true, openToAllReps: false, ...hours });
    expect((await findSettings(linked))!.repVisitSettings).toEqual({ enabled: true, openToAllReps: false, ...hours });

    const ids = async (o: { all: boolean; linkedTenantIds: string[] }) => (await listRepBookableSettings(o)).map((r) => r.tenantId).sort();
    expect(await ids({ all: false, linkedTenantIds: [linked] })).toEqual([linked, open].sort());
    expect(await ids({ all: false, linkedTenantIds: [] })).toEqual([open]);
    expect(await ids({ all: true, linkedTenantIds: [] })).toEqual([linked, open, closed].sort());
  });
});

describe('clinic record', () => {
  it('sets the time zone (keeping other settings) and a unique location code', async () => {
    const a = await tenant('tz1');
    const b = await tenant('tz2');
    await setTenantTimezone(a, 'Asia/Tokyo');
    const [row] = await db().select({ s: tenants.settings }).from(tenants).where(eq(tenants.id, a));
    expect(row.s).toEqual({ timezone: 'Asia/Tokyo', currency: 'PHP' });
    await setTenantLocationCode(a, 'sun');
    expect(await getTenantZoneAndCode(a)).toEqual({ timezone: 'Asia/Tokyo', locationCode: 'sun', subdomain: 'tz1' });
    expect(pgError(await setTenantLocationCode(b, 'sun').catch((e) => e))?.code).toBe('23505');
    await setTenantLocationCode(a, null);
    await setTenantLocationCode(b, 'sun');
    expect(await subdomainTaken('tz2')).toBe(true);
    expect(await subdomainTaken('nope')).toBe(false);
  });
});

describe('creating a clinic', () => {
  const input = (over: Partial<NewClinic> = {}): NewClinic => ({
    name: ' Sunrise Medical ',
    subdomain: 'Sunrise',
    displayName: 'Sunrise Clinic',
    email: 'Front@Sunrise.dev',
    phone: '+639171234567',
    address: { country: 'Philippines', street: '1 Rizal St', city: 'Cebu City', state: 'Cebu', zipCode: '6000' },
    dateFormat: 'DD/MM/YYYY',
    trialDays: 14,
    admin: { name: 'Ana  Reyes Cruz', email: ' Ana@Sunrise.dev ' },
    ...over,
  });

  it('writes the clinic, its roles with access, the invited admin and profile, and settings', async () => {
    const result = await createClinic(input());
    expect(result).toMatchObject({ ok: true, inviteToken: expect.any(String) });
    if (!result.ok) return;
    const t = result.tenantId;

    const [clinic] = await db().select().from(tenants).where(eq(tenants.id, t));
    expect(clinic).toMatchObject({ name: 'Sunrise Medical', subdomain: 'sunrise', email: 'front@sunrise.dev', subscriptionPlan: 'trial', subscriptionStatus: 'active' });
    expect(clinic.settings).toEqual({ timezone: 'Asia/Manila', currency: 'PHP', dateFormat: 'DD/MM/YYYY' });
    const days = (clinic.subscriptionExpiresAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThan(14.1);

    const clinicRoles = await db().select().from(roles).where(eq(roles.tenantId, t));
    expect(clinicRoles.map((r) => r.name).sort()).toEqual([...CLINIC_ROLES].sort());
    const adminRole = clinicRoles.find((r) => r.name === 'admin')!;
    const grants = await db().select().from(rolePermissions).where(eq(rolePermissions.roleId, adminRole.id));
    expect(grants.length).toBeGreaterThan(0);
    expect((await db().select().from(permissions).where(eq(permissions.tenantId, t))).length).toBeGreaterThan(grants.length);

    const [login] = await db().select().from(users).where(eq(users.tenantId, t));
    expect(login).toMatchObject({ id: result.adminUserId, name: 'Ana  Reyes Cruz', email: 'ana@sunrise.dev', roleId: adminRole.id, adminProfileId: result.adminProfileId, status: 'active', mustSetPassword: true });
    expect(login.inviteTokenHash).toBeTruthy();
    const [profile] = await db().select().from(admins).where(eq(admins.id, result.adminProfileId));
    expect(profile).toMatchObject({ tenantId: t, firstName: 'Ana', lastName: 'Reyes Cruz', department: 'Administration', accessLevel: 'full' });

    const s = (await findSettings(t))!;
    expect(s).toMatchObject({
      clinicName: 'Sunrise Clinic',
      clinicAddress: '1 Rizal St, Cebu City, Cebu 6000',
      clinicEmail: 'front@sunrise.dev',
      generalSettings: { dateFormat: 'DD/MM/YYYY', timezone: 'Asia/Manila' },
      billingSettings: { currency: 'PHP' },
    });
    expect(s.clinicPhone).not.toBe('');
  });

  it('signs the admin in with a chosen password instead of an invite (the CLI wizard)', async () => {
    const result = await createClinic(input({ trialDays: 7, admin: { name: 'Solo', email: 'solo@x.dev', passwordHash: '$2a$10$hash' } }));
    expect(result).toMatchObject({ ok: true, inviteToken: null });
    const [login] = await db().select().from(users).where(eq(users.email, 'solo@x.dev'));
    expect(login).toMatchObject({ password: '$2a$10$hash', mustSetPassword: false });
    const [profile] = await db().select().from(admins).where(eq(admins.email, 'solo@x.dev'));
    expect(profile).toMatchObject({ firstName: 'Solo', lastName: 'User' });
  });

  it('refuses an email any clinic already uses, or a taken subdomain, and writes nothing', async () => {
    await createClinic(input());
    expect(await emailHasAccount('ANA@sunrise.dev')).toBe(true);
    expect(await createClinic(input({ subdomain: 'other' }))).toEqual({ ok: false, reason: 'email-in-use' });
    expect(await createClinic(input({ admin: { name: 'B', email: 'b@x.dev' } }))).toEqual({ ok: false, reason: 'subdomain-taken' });
    expect(await db().select().from(tenants)).toHaveLength(1);
    expect(await db().select().from(admins).where(eq(admins.email, 'b@x.dev'))).toEqual([]);
  });

  it('lets only one of two sign-ups with the same email through', async () => {
    const results = await Promise.all([
      createClinic(input({ subdomain: 'one' })),
      createClinic(input({ subdomain: 'two' })),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'email-in-use' }]);
    expect(await db().select().from(users).where(and(eq(users.email, 'ana@sunrise.dev')))).toHaveLength(1);
  });
});
