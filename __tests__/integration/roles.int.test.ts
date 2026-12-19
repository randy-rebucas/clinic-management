import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { permissions, rolePermissions, roles, tenants, userPermissions, users } from '@/lib/db/schema';
import {
  countUsersWithRole,
  createTenantPermission,
  deleteTenantPermission,
  deleteTenantRole,
  getTenantPermission,
  getTenantRoleWithPermissions,
  isTenantAdmin,
  listGrantedPermissions,
  listRoleGrants,
  listTenantPermissions,
  listTenantRolesWithPermissions,
  loadRolesPageRows,
  replaceRoleGrants,
  updateTenantPermission,
  updateTenantRole,
} from '@/lib/data/roles';
import { createStandardRole, findOrCreateStandardRole } from '@/lib/standard-roles';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function user(tenantId: string | null, roleId: string, extra: Partial<typeof users.$inferInsert> = {}) {
  const id = newId();
  await db().insert(users).values({ id, name: 'U', email: `${id}@x.dev`, password: 'h', tenantId, roleId, ...extra });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('standard roles', () => {
  it('creates a role with its grants once, and finds it afterwards', async () => {
    const t = await tenant('std');
    const first = await createStandardRole(t, 'nurse');
    expect(first.created).toBe(true);
    expect(first.role._id).toBe(first.role.id);
    expect(first.role).toMatchObject({ tenantId: t, name: 'nurse', isActive: true });

    const grants = await listRoleGrants(t, first.role.id);
    expect(grants.length).toBeGreaterThan(0);
    const links = await db().select().from(rolePermissions).where(eq(rolePermissions.roleId, first.role.id));
    expect(links).toHaveLength(grants.length);

    const again = await createStandardRole(t, 'nurse');
    expect(again).toMatchObject({ created: false, role: { id: first.role.id } });
    expect(await listRoleGrants(t, first.role.id)).toHaveLength(grants.length);

    expect((await findOrCreateStandardRole(t, 'nurse'))?.id).toBe(first.role.id);
    expect((await findOrCreateStandardRole(t, 'medical-technologist'))?.name).toBe('medical-technologist');
    expect(await findOrCreateStandardRole(t, 'employee')).toBeNull();
  });

  it('survives two clinics racing to create the same role', async () => {
    const t = await tenant('race');
    const results = await Promise.all([createStandardRole(t, 'doctor'), createStandardRole(t, 'doctor')]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.role.id)).size).toBe(1);
  });
});

describe('access checks', () => {
  it("reads the user's and the role's grants in this clinic only", async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const { role } = await createStandardRole(a, 'receptionist');
    const u = await user(a, role.id);
    await createTenantPermission(a, { userId: u }, { resource: 'reports', actions: ['read'] });
    await db().insert(permissions).values({ id: newId(), tenantId: b, userId: u, resource: 'billing', actions: ['delete'] });

    const granted = await listGrantedPermissions(u, role.id, a);
    expect(granted).toContainEqual({ resource: 'reports', actions: ['read'] });
    expect(granted.some((g) => g.resource === 'billing')).toBe(false);
    expect(granted.length).toBe((await listRoleGrants(a, role.id)).length + 1);

    expect(await listGrantedPermissions('', '', a)).toEqual([]);
    expect(await listGrantedPermissions(u, 'not-hex', null)).toEqual([]);
  });

  it('recognises the clinic admin', async () => {
    const t = await tenant('adm');
    const { role: admin } = await createStandardRole(t, 'admin');
    const { role: nurse } = await createStandardRole(t, 'nurse');
    expect(await isTenantAdmin(t, await user(t, admin.id))).toBe(true);
    expect(await isTenantAdmin(t, await user(t, nurse.id))).toBe(false);
    expect(await isTenantAdmin(await tenant('other'), await user(t, admin.id))).toBe(false);
  });
});

describe('role editor', () => {
  it('replaces managed grants and keeps the rest', async () => {
    const t = await tenant('edit');
    const { role } = await createStandardRole(t, 'accountant');
    const before = await listRoleGrants(t, role.id);
    const [drop, ...keep] = before;

    await replaceRoleGrants(t, role.id, { removeIds: [drop.id], create: [{ resource: 'queue', actions: ['read'] }] });

    const after = await listRoleGrants(t, role.id);
    expect(after.map((g) => g.id)).not.toContain(drop.id);
    expect(after.map((g) => g.id)).toEqual(expect.arrayContaining(keep.map((g) => g.id)));
    expect(after).toContainEqual(expect.objectContaining({ resource: 'queue', actions: ['read'] }));
    const links = await db().select().from(rolePermissions).where(eq(rolePermissions.roleId, role.id));
    expect(links).toHaveLength(after.length);
  });

  it('returns roles in the Mongo-era shape, highest level first', async () => {
    const t = await tenant('shape');
    await createStandardRole(t, 'nurse');
    await createStandardRole(t, 'admin');
    const list = await listTenantRolesWithPermissions(t);
    expect(list[0].name).toBe('admin');
    expect(list[0]).toHaveProperty('_id');
    expect(list[0]).not.toHaveProperty('id');
    expect(list[1].permissions[0]).toEqual({ _id: expect.any(String), resource: expect.any(String), actions: expect.any(Array) });

    const updated = await updateTenantRole(t, list[1]._id, { displayName: 'RN', isActive: false });
    expect(updated).toMatchObject({ displayName: 'RN', isActive: false });
    expect((await getTenantRoleWithPermissions(t, list[1]._id))?.displayName).toBe('RN');
  });

  it('deletes a role with its grants', async () => {
    const t = await tenant('del');
    const { role } = await createStandardRole(t, 'doctor');
    expect(await countUsersWithRole(role.id)).toBe(0);
    await deleteTenantRole(t, role.id);
    expect(await getTenantRoleWithPermissions(t, role.id)).toBeNull();
    expect(await db().select().from(permissions).where(eq(permissions.roleId, role.id))).toEqual([]);
  });

  it('loads the roles page rows: grants, personal grants and head counts', async () => {
    const t = await tenant('page');
    const { role } = await createStandardRole(t, 'nurse');
    const open = await user(t, role.id);
    await user(t, role.id, { status: 'inactive' });
    await createTenantPermission(t, { userId: open }, { resource: 'reports', actions: ['read'] });

    const rows = await loadRolesPageRows(t);
    expect(rows.roleRows.map((r) => r.id)).toEqual([role.id]);
    expect(rows.counts).toEqual([{ roleId: role.id, n: 1 }]);
    expect(rows.personalGrants).toEqual([expect.objectContaining({ userId: open, resource: 'reports' })]);
    expect(rows.roleGrants.every((g) => g.roleId === role.id)).toBe(true);
  });
});

describe('permission rows', () => {
  it('creates, lists with owners, updates and deletes with links', async () => {
    const t = await tenant('perm');
    const { role } = await createStandardRole(t, 'nurse');
    const u = await user(t, role.id, { name: 'Nina' });

    const id = await createTenantPermission(t, { userId: u }, { resource: 'reports', actions: ['read'] });
    expect(await db().select().from(userPermissions).where(eq(userPermissions.permissionId, id))).toHaveLength(1);

    const got = await getTenantPermission(t, id);
    expect(got).toMatchObject({ _id: id, user: { _id: u, name: 'Nina' }, resource: 'reports', actions: ['read'] });
    expect(got).not.toHaveProperty('role');

    expect((await listTenantPermissions(t, { userId: u })).map((p) => p._id)).toEqual([id]);
    expect(await listTenantPermissions(t, { resource: 'nothing' })).toEqual([]);

    expect(await updateTenantPermission(t, id, { actions: ['read', 'export'] })).toBe(true);
    expect((await getTenantPermission(t, id))?.actions).toEqual(['read', 'export']);
    expect(await updateTenantPermission(await tenant('x'), id, { actions: [] })).toBe(false);

    expect(await deleteTenantPermission(t, id)).toBe(true);
    expect(await deleteTenantPermission(t, id)).toBe(false);
    expect(await db().select().from(userPermissions).where(eq(userPermissions.permissionId, id))).toEqual([]);
  });
});

it('keeps system roles out of a clinic', async () => {
  const t = await tenant('sys');
  await db().insert(roles).values({ id: newId(), name: 'admin', displayName: 'Admin', tenantId: null });
  expect(await listTenantRolesWithPermissions(t)).toEqual([]);
});
