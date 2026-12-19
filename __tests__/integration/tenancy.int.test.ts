import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('@/lib/email', () => ({
  isEmailConfigured: () => false,
  sendEmail: vi.fn(),
  generateSetPasswordEmail: vi.fn(() => ({ subject: '', html: '', text: '' })),
}));

vi.mock('@/lib/api/tenant-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(),
}));
vi.mock('@/app/lib/dal', async (orig) => ({ ...(await orig<typeof import('@/app/lib/dal')>()), revokeUserSessions: vi.fn() }));
vi.mock('@/lib/audit', () => ({ createAuditLog: vi.fn() }));

import { NextRequest } from 'next/server';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { auditLogs, conversationMembers, conversations, messages, nurses, patientNotes, patients, permissions, roles, tenants, users } from '@/lib/db/schema';
import { createStaffMember, deleteStaffProfile, getStaffProfile, listStaffProfiles, updateStaffProfile } from '@/lib/data/staff';
import {
  countOpenTenantUsers,
  findAccountByEmail,
  findTenantAccount,
  linkedProfile,
  listAccountsForProfiles,
  listTenantUsers,
  setAccountInvite,
  setTemporaryPassword,
  tenantUserFigures,
  updateTenantAccount,
} from '@/lib/data/users';
import { getOwnPassword, listOwnSignInActivity, loadAccountRow, saveOwnProfile, setOwnPassword } from '@/lib/data/account';
import { createSupportBroadcast, deliverBroadcastToClinic, sendStaffMessage, startDirectConversation } from '@/lib/data/chat';
import { createTenantPermission } from '@/lib/data/roles';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { DELETE as removeStaff } from '@/app/api/staff/[id]/route';
import { createStandardRole } from '@/lib/standard-roles';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain, displayName: `${subdomain} clinic` });
  return id;
}

const nurse = (email: string, extra: Record<string, unknown> = {}) => ({ firstName: 'Nina', lastName: 'Cruz', email, phone: '09170000000', ...extra });

beforeEach(resetDb);
afterAll(closeDb);

describe('adding staff', () => {
  it('creates the profile and an invited account with the clinic role (made on demand)', async () => {
    const t = await tenant('add');
    const { profile, account, created } = await createStaffMember(t, 'nurse', nurse('nina@x.dev'));
    expect(created).toBe(true);
    expect(profile).toMatchObject({ tenantId: t, firstName: 'Nina', email: 'nina@x.dev', status: 'active' });
    expect(profile).not.toHaveProperty('internalNotes');
    expect(account).toMatchObject({ email: 'nina@x.dev', name: 'Nina Cruz', status: 'active', mustSetPassword: true, nurseProfile: profile.id });
    const [u] = await db().select().from(users).where(eq(users.id, account!.id));
    expect(u.inviteTokenHash).toMatch(/^[a-f0-9]{64}$/);
    const [role] = await db().select().from(roles).where(eq(roles.id, u.roleId));
    expect(role).toMatchObject({ tenantId: t, name: 'nurse' });
  });

  it('uses a preset temporary password instead of an invite', async () => {
    const t = await tenant('preset');
    const { account, created } = await createStaffMember(t, 'receptionist', nurse('r@x.dev'), { preset: { passwordHash: 'hash', sealed: 'sealed' } });
    expect(created).toBe(true);
    const [u] = await db().select().from(users).where(eq(users.id, account!.id));
    expect(u).toMatchObject({ password: 'hash', tempPassword: 'sealed', mustSetPassword: false, inviteTokenHash: null });
    expect(u.tempPasswordExpiresAt).toBeInstanceOf(Date);
  });

  it("links this clinic's account with the same email, and never another clinic's", async () => {
    const t = await tenant('link');
    const other = await tenant('other');
    const { role } = await createStandardRole(t, 'nurse');
    const { role: otherRole } = await createStandardRole(other, 'nurse');
    const mine = newId();
    await db().insert(users).values({ id: mine, tenantId: t, name: 'Old', email: 'same@x.dev', password: 'p', roleId: role.id });
    await db().insert(users).values({ id: newId(), tenantId: other, name: 'Theirs', email: 'theirs@x.dev', password: 'p', roleId: otherRole.id });

    const linked = await createStaffMember(t, 'nurse', nurse('same@x.dev'));
    expect(linked).toMatchObject({ created: false, account: { id: mine, nurseProfile: linked.profile.id } });

    const fresh = await createStaffMember(t, 'nurse', nurse('theirs@x.dev'));
    expect(fresh.created).toBe(true);
    expect(fresh.account?.tenantId).toBe(t);
  });

  it('saves the profile without an account when the email belongs to another profile', async () => {
    const t = await tenant('busy');
    const first = await createStaffMember(t, 'nurse', nurse('two@x.dev'));
    const second = await createStaffMember(t, 'accountant', nurse('two@x.dev'));
    expect(second.account).toBeNull();
    expect(await getStaffProfile(t, 'accountant', second.profile.id)).not.toBeNull();
    expect((await findTenantAccount(t, { id: first.account!.id }))?.accountantProfile).toBeNull();
  });

  it('refuses a second profile with the same email', async () => {
    const t = await tenant('dup');
    await createStaffMember(t, 'nurse', nurse('d@x.dev'));
    await expect(createStaffMember(t, 'nurse', nurse('d@x.dev'))).rejects.toMatchObject({ cause: { code: '23505' } });
    expect(await db().select().from(nurses)).toHaveLength(1);
  });
});

describe('staff profiles', () => {
  it('lists, updates (clearing fields) and deletes with the unused account', async () => {
    const t = await tenant('prof');
    const a = await createStaffMember(t, 'nurse', nurse('a@x.dev', { lastName: 'Zamora', department: 'ER' }));
    await createStaffMember(t, 'nurse', nurse('b@x.dev', { lastName: 'Abad' }));
    expect((await listStaffProfiles(t, 'nurse', 10)).map((p) => p.lastName)).toEqual(['Abad', 'Zamora']);

    const updated = await updateStaffProfile(t, 'nurse', a.profile.id, { department: null, title: 'RN' });
    expect(updated).toMatchObject({ department: null, title: 'RN' });
    expect(await updateStaffProfile(await tenant('x'), 'nurse', a.profile.id, { title: 'no' })).toBeNull();

    const accounts = await listAccountsForProfiles(t, 'nurseProfile', [a.profile.id]);
    expect(accounts.map((x) => x.id)).toEqual([a.account!.id]);

    await deleteStaffProfile(t, 'nurse', a.profile.id, a.account!.id);
    expect(await getStaffProfile(t, 'nurse', a.profile.id)).toBeNull();
    expect(await findTenantAccount(t, { id: a.account!.id })).toBeNull();
  });
});

describe('removing staff added by mistake', () => {
  async function remove(tenantId: string, adminId: string, profileId: string) {
    vi.mocked(requireTenantSession).mockResolvedValue({ tenantId, session: { userId: adminId, email: 'admin@x.dev', role: 'admin', tenantId } } as any);
    return removeStaff(new NextRequest(`http://x/api/staff/${profileId}?type=nurse`, { method: 'DELETE' }), { params: Promise.resolve({ id: profileId }) });
  }

  it('removes an unused account that has a support thread, a chat and a personal permission', async () => {
    const t = await tenant('mistake');
    const colleague = (await createStaffMember(t, 'nurse', nurse('c@x.dev'))).account!.id;
    const { profile, account } = await createStaffMember(t, 'nurse', nurse('m@x.dev'));
    const her = account!.id;
    const broadcast = await createSupportBroadcast({ body: 'Hello', audience: 'all-staff', tenantIds: [t], sentByEmail: 's@x.dev' });
    expect(await deliverBroadcastToClinic(broadcast, t, [colleague, her], { body: 'Hello', agentEmail: 's@x.dev' }, { clinics: 0, recipients: 0 })).toBe(2);
    const { conversation } = await startDirectConversation(t, colleague, her);
    await sendStaffMessage(conversation, colleague, 'Welcome');
    await createTenantPermission(t, { userId: her }, { resource: 'invoices', actions: ['read'] });

    expect((await remove(t, colleague, profile.id)).status).toBe(200);
    expect(await findTenantAccount(t, { id: her })).toBeNull();
    expect(await getStaffProfile(t, 'nurse', profile.id)).toBeNull();
    expect(await db().select().from(permissions).where(eq(permissions.userId, her))).toHaveLength(0);
    expect(await db().select().from(conversationMembers).where(eq(conversationMembers.userId, her))).toHaveLength(0);
    // Her support thread goes; the colleague's own thread and their side of the chat stay.
    const left = await db().select().from(conversations);
    expect(left.map((c) => c.kind ?? 'direct').sort()).toEqual(['direct', 'support']);
    expect(await db().select().from(messages)).toHaveLength(2);
  });

  it('answers 409 and removes nothing when a record still names the account', async () => {
    const t = await tenant('named');
    const admin = (await createStaffMember(t, 'nurse', nurse('adm@x.dev'))).account!.id;
    const { profile, account } = await createStaffMember(t, 'nurse', nurse('n@x.dev'));
    await createTenantPermission(t, { userId: account!.id }, { resource: 'invoices', actions: ['read'] });
    const patientId = newId();
    await db().insert(patients).values({ id: patientId, firstName: 'Ana', lastName: 'Reyes', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', phone: '09171234567' });
    await db().insert(patientNotes).values({ tenantId: t, patientId, authorUserId: account!.id, authorName: 'N', authorRole: 'nurse', content: 'x' });
    const res = await remove(t, admin, profile.id);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/is named on records/);
    expect(await findTenantAccount(t, { id: account!.id })).not.toBeNull();
    expect(await db().select().from(permissions).where(eq(permissions.userId, account!.id))).toHaveLength(1);
  });
});

describe('/admin/users', () => {
  async function seed() {
    const t = await tenant('users');
    const { role: nurseRole } = await createStandardRole(t, 'nurse');
    const { role: admin } = await createStandardRole(t, 'admin');
    const old = new Date(Date.now() - 90 * 86400_000);
    const add = async (name: string, extra: Partial<typeof users.$inferInsert> = {}) => {
      const id = newId();
      await db().insert(users).values({ id, tenantId: t, name, email: `${name.toLowerCase()}@x.dev`, password: 'p', roleId: nurseRole.id, ...extra });
      return id;
    };
    const ids = {
      ann: await add('ann', { lastLogin: new Date(), roleId: admin.id }),
      bob: await add('Bob', { mustSetPassword: true, inviteExpiresAt: new Date(Date.now() + 86400_000) }),
      cy: await add('cy', { mustSetPassword: true, inviteExpiresAt: new Date(Date.now() - 86400_000) }),
      dee: await add('dee', { status: 'suspended' }),
      eve: await add('eve', { status: 'inactive' }),
      fay: await add('fay', { lastLogin: old, totpEnabled: true }),
    };
    return { t, ids, nurseRole, admin };
  }

  it('filters by state, role and search, sorts case-insensitively and pages', async () => {
    const { t, ids, admin } = await seed();
    const list = (o: Partial<Parameters<typeof listTenantUsers>[1]>) => listTenantUsers(t, { sort: 'name', page: 1, limit: 50, ...o });

    expect((await list({})).rows.map((r) => r.name)).toEqual(['ann', 'Bob', 'cy', 'dee', 'eve', 'fay']);
    expect((await list({ show: { filter: 'invited', idleDays: 60 } })).rows.map((r) => r.id)).toEqual([ids.bob]);
    expect((await list({ show: { filter: 'invite-expired', idleDays: 60 } })).rows.map((r) => r.id)).toEqual([ids.cy]);
    expect((await list({ show: { filter: 'idle', idleDays: 60 } })).rows.map((r) => r.id)).toEqual([ids.fay]);
    expect((await list({ show: { filter: 'no-two-step', idleDays: 60 } })).rows.map((r) => r.id)).toEqual([ids.ann, ids.dee]);
    expect((await list({ roleId: admin.id })).rows.map((r) => r.id)).toEqual([ids.ann]);
    expect((await list({ search: 'BO' })).rows.map((r) => r.id)).toEqual([ids.bob]);
    expect((await list({ search: '%' })).total).toBe(0);

    const page2 = await list({ limit: 4, page: 2 });
    expect(page2.total).toBe(6);
    expect(page2.rows.map((r) => r.name)).toEqual(['eve', 'fay']);
    expect((await list({ sort: 'last-sign-in', limit: 1 })).rows[0].lastLogin).toBeNull();
    expect((await list({})).rows[0].role).toMatchObject({ id: admin.id, name: 'admin' });
  });

  it('counts accounts for the plan and the insights', async () => {
    const { t } = await seed();
    expect(await countOpenTenantUsers(t)).toBe(5);
    const { counts, perRole } = await tenantUserFigures(t, 60);
    expect(counts).toMatchObject({ active: 2, invited: 1, 'invite-expired': 1, suspended: 1, inactive: 1, idle: 1, twoStepOn: 1, twoStepTotal: 3, adminsWithout: 1 });
    expect(perRole.reduce((n, r) => n + r.n, 0)).toBe(5);
  });

  it('updates accounts, invites and temporary passwords within the clinic only', async () => {
    const { t, ids } = await seed();
    const other = await tenant('other');
    expect(await updateTenantAccount(other, ids.ann, { status: 'suspended' })).toBeNull();
    expect((await updateTenantAccount(t, ids.ann, { name: 'Ann B' }))?.name).toBe('Ann B');

    const until = new Date(Date.now() + 3600_000);
    expect((await setAccountInvite(t, ids.bob, { inviteTokenHash: 'h', inviteExpiresAt: until }))?.inviteExpiresAt).toEqual(until);
    expect(await setTemporaryPassword(t, ids.bob, { passwordHash: 'x', sealed: 's', expiresAt: until })).toBe(true);
    const [bob] = await db().select().from(users).where(eq(users.id, ids.bob));
    expect(bob).toMatchObject({ mustSetPassword: false, inviteTokenHash: null, tempPassword: 's' });

    expect((await findAccountByEmail('ann@x.dev'))?.id).toBe(ids.ann);
    expect(linkedProfile({ nurseProfile: 'n1' })).toEqual({ key: 'nurseProfile', id: 'n1' });
    expect(linkedProfile({})).toBeNull();
  });
});

describe('own account', () => {
  it('loads with clinic and role, saves name with the profile, changes password', async () => {
    const t = await tenant('own');
    const { profile, account } = await createStaffMember(t, 'nurse', nurse('own@x.dev', { title: 'RN' }));
    const row = await loadAccountRow(account!.id);
    expect(row).toMatchObject({ name: 'Nina Cruz', roleName: 'nurse', clinicDisplayName: 'own clinic', nurseProfile: profile.id, doctorProfile: null });

    await saveOwnProfile(account!.id, 'Nina Reyes', { field: 'nurseProfile', id: profile.id, firstName: 'Nina', lastName: 'Reyes', title: null, phone: '0918' });
    expect(await getStaffProfile(t, 'nurse', profile.id)).toMatchObject({ lastName: 'Reyes', title: null, phone: '0918' });
    expect((await loadAccountRow(account!.id))?.name).toBe('Nina Reyes');

    await setOwnPassword(account!.id, 'new-hash');
    expect(await getOwnPassword(account!.id)).toMatchObject({ password: 'new-hash', email: 'own@x.dev' });
    const [u] = await db().select().from(users).where(eq(users.id, account!.id));
    expect(u.inviteTokenHash).toBeNull();
  });

  it('lists own sign-ins and password changes, newest first, skipping failures', async () => {
    const uid = newId();
    const at = (m: number) => new Date(Date.now() - m * 60_000);
    await db().insert(auditLogs).values([
      { userId: uid, action: 'login', resource: 'system', timestamp: at(3) },
      { userId: uid, action: 'password_change', resource: 'user', timestamp: at(1) },
      { userId: uid, action: 'login', resource: 'system', success: false, timestamp: at(0) },
      { userId: uid, action: 'update', resource: 'user', timestamp: at(2) },
    ]);
    expect((await listOwnSignInActivity(uid, 8)).map((r) => r.action)).toEqual(['password_change', 'login']);
  });
});
