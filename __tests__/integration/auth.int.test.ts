import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { auditLogs, medicalRepresentatives, roles, tenants, users } from '@/lib/db/schema';
import {
  addRevokedUserSession,
  bumpUserSessionVersion,
  claimTotpStep,
  confirmTotpEnrollment,
  disableTotp,
  findStaffUserById,
  findStaffUserForSignIn,
  findUserByInviteTokenHash,
  getUserSessionRow,
  getUserSessionVersion,
  getUserSummary,
  getUserTotp,
  setPasswordFromInvite,
  setPendingTotpSecret,
} from '@/lib/data/users';
import { auditEntryExistsSince } from '@/lib/data/audit';
import { createAuditLog, recentlyLogged } from '@/lib/audit';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function role(name: (typeof roles.$inferInsert)['name'], tenantId: string | null = null) {
  const id = newId();
  await db().insert(roles).values({ id, name, displayName: name.toUpperCase(), tenantId });
  return id;
}

async function user(values: Partial<typeof users.$inferInsert> & { roleId: string; email: string }) {
  const id = newId();
  await db().insert(users).values({ id, name: 'Test User', password: 'hash', ...values });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('staff sign-in lookup', () => {
  it('finds the account in this clinic only, with its role and secrets', async () => {
    const a = await tenant('clinic-a');
    const b = await tenant('clinic-b');
    const doctor = await role('doctor', a);
    const id = await user({ email: 'doc@x.dev', tenantId: a, roleId: doctor, tempPassword: 'Abc12345' });
    await user({ email: 'doc@x.dev', tenantId: b, roleId: doctor });

    const found = await findStaffUserForSignIn('doc@x.dev', a);
    expect(found).toMatchObject({
      id,
      email: 'doc@x.dev',
      tenantId: a,
      status: 'active',
      totpEnabled: false,
      sessionVersion: 0,
      mustSetPassword: false,
      roleId: doctor,
      roleName: 'doctor',
      roleDisplayName: 'DOCTOR',
      isMedicalRep: false,
      password: 'hash',
      tempPassword: 'Abc12345',
    });
    expect(await findStaffUserForSignIn('nobody@x.dev', a)).toBeNull();
    expect(await findStaffUserForSignIn('doc@x.dev', 'not-an-id')).toBeNull();
  });

  it('without a clinic, only finds tenant-less accounts', async () => {
    const a = await tenant('clinic-a');
    const admin = await role('admin');
    await user({ email: 'staff@x.dev', tenantId: a, roleId: admin });
    expect(await findStaffUserForSignIn('staff@x.dev', null)).toBeNull();
    const platform = await user({ email: 'staff@x.dev', tenantId: null, roleId: admin });
    expect((await findStaffUserForSignIn('staff@x.dev', null))?.id).toBe(platform);
  });

  it('flags medical representatives and never returns secrets by id', async () => {
    const rep = await role('medical-representative');
    const repProfile = newId();
    await db().insert(medicalRepresentatives).values({
      id: repProfile,
      firstName: 'R',
      lastName: 'Ep',
      email: 'rep@x.dev',
      phone: '09170000000',
      company: 'Pharma',
    } as typeof medicalRepresentatives.$inferInsert);
    const id = await user({ email: 'rep@x.dev', roleId: rep, medicalRepresentativeProfileId: repProfile });
    const found = await findStaffUserById(id);
    expect(found?.isMedicalRep).toBe(true);
    expect(found).not.toHaveProperty('password');
    expect(await findStaffUserById('0'.repeat(24))).toBeNull();
    expect(await findStaffUserById('bad')).toBeNull();
  });
});

describe('session state', () => {
  it('reads state, bumps versions and keeps only unexpired revoked tokens', async () => {
    const t = await tenant('sess');
    const nurse = await role('nurse', t);
    const id = await user({
      email: 'n@x.dev',
      tenantId: t,
      roleId: nurse,
      revokedSessions: [{ jti: 'old', exp: new Date(Date.now() - 60_000).toISOString() }],
    });

    expect(await getUserSessionRow(id)).toEqual({
      status: 'active',
      sessionVersion: 0,
      tenantId: t,
      roleId: nurse,
      roleName: 'nurse',
      revokedJtis: ['old'],
    });

    expect(await bumpUserSessionVersion(id)).toBe(1);
    expect(await getUserSessionVersion(id)).toBe(1);
    expect(await bumpUserSessionVersion(newId())).toBeNull();

    await addRevokedUserSession(id, 'a', new Date(Date.now() + 60_000));
    await addRevokedUserSession(id, 'b', new Date(Date.now() + 60_000));
    expect((await getUserSessionRow(id))?.revokedJtis).toEqual(['a', 'b']);
  });

  it('summarises the user for the app shell without secrets', async () => {
    const admin = await role('admin');
    const id = await user({ email: 'a@x.dev', roleId: admin, name: 'Ann Admin', totpSecret: 's' });
    const summary = await getUserSummary(id);
    expect(summary).toMatchObject({ id, name: 'Ann Admin', email: 'a@x.dev', roleName: 'admin', roleDisplayName: 'ADMIN' });
    expect(summary).not.toHaveProperty('password');
    expect(summary).not.toHaveProperty('totpSecret');
  });
});

describe('two-step codes', () => {
  it('refuses a replayed or older time step', async () => {
    const id = await user({ email: 't@x.dev', roleId: await role('admin') });
    expect(await claimTotpStep(id, 100)).toBe(true);
    expect(await claimTotpStep(id, 100)).toBe(false);
    expect(await claimTotpStep(id, 99)).toBe(false);
    expect(await claimTotpStep(id, 101)).toBe(true);
  });

  it('confirms only the enrollment it was started for, then disables cleanly', async () => {
    const id = await user({ email: 't@x.dev', roleId: await role('admin') });
    await setPendingTotpSecret(id, 'pending-1');
    expect(await confirmTotpEnrollment(id, 'pending-0', 'sealed', 5)).toBe(false);
    expect(await confirmTotpEnrollment(id, 'pending-1', 'sealed', 5)).toBe(true);
    expect(await getUserTotp(id)).toEqual({ totpSecret: 'sealed', totpPendingSecret: null, totpLastUsedStep: 5, totpEnabled: true });

    await disableTotp(id);
    expect(await getUserTotp(id)).toEqual({ totpSecret: null, totpPendingSecret: null, totpLastUsedStep: null, totpEnabled: false });
  });
});

describe('invite links', () => {
  it('sets the password once, and only while the link is valid', async () => {
    const admin = await role('admin');
    const future = new Date(Date.now() + 3600_000);
    const id = await user({
      email: 'i@x.dev',
      roleId: admin,
      mustSetPassword: true,
      inviteTokenHash: 'h1',
      inviteExpiresAt: future,
      tempPassword: 'temp',
      tempPasswordExpiresAt: future,
    });
    expect(await findUserByInviteTokenHash('h1')).toMatchObject({ id, email: 'i@x.dev', inviteTokenHash: 'h1', isMedicalRep: false });

    expect(await setPasswordFromInvite(id, 'h1', 'new-hash')).toBe(true);
    expect(await setPasswordFromInvite(id, 'h1', 'again')).toBe(false);
    const [row] = await db().select().from(users).where(eq(users.id, id));
    expect(row).toMatchObject({ password: 'new-hash', mustSetPassword: false, inviteTokenHash: null, tempPassword: null });

    const expired = await user({ email: 'e@x.dev', roleId: admin, inviteTokenHash: 'h2', inviteExpiresAt: new Date(Date.now() - 60_000) });
    expect(await setPasswordFromInvite(expired, 'h2', 'x')).toBe(false);
  });
});

describe('audit log', () => {
  it('writes entries, dropping ids that are not 24-hex', async () => {
    const t = await tenant('aud');
    const uid = newId();
    await createAuditLog({
      userId: uid,
      tenantId: t,
      action: 'login',
      resource: 'system',
      resourceId: 'not-an-id',
      metadata: { at: new Date('2026-01-01T00:00:00Z') },
    });
    const rows = await db().select().from(auditLogs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: uid, tenantId: t, action: 'login', resourceId: null, success: true, isSensitive: false });
    expect(rows[0].metadata).toEqual({ at: '2026-01-01T00:00:00.000Z' });
  });

  it('de-duplicates by fields and metadata within the window', async () => {
    const t = await tenant('dup');
    const uid = newId();
    await createAuditLog({ userId: uid, tenantId: t, action: 'view', resource: 'report', metadata: { report: 'income', from: '2026-10-01' } });

    expect(await recentlyLogged({ userId: uid, tenantId: t, action: 'view', metadata: { report: 'income' } }, 5)).toBe(true);
    expect(await recentlyLogged({ userId: uid, tenantId: t, action: 'view', metadata: { report: 'bir' } }, 5)).toBe(false);
    expect(await recentlyLogged({ userId: newId(), action: 'view' }, 5)).toBe(false);
    expect(await auditEntryExistsSince({ userId: uid }, new Date(Date.now() + 60_000))).toBe(false);
  });
});
