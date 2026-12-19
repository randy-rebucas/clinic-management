// No 'server-only' here: lib/standard-roles.ts uses this module, and it is loaded by the
// staff-profile model hooks (models/staff-user-link.ts), which tsx scripts run too.

import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { permissions, rolePermissions, roles, userPermissions, users, ROLE_NAMES } from '@/lib/db/schema';

/**
 * Roles and Permission rows (Postgres). Replaces the Role / Permission model calls in
 * app/lib/auth-helpers.ts, lib/roles-page.ts, lib/standard-roles.ts and app/api/{roles,permissions}.
 *
 * A Permission row belongs to exactly one user or one role (check constraint). The Mongo
 * `Role.permissions[]` / `User.permissions[]` id arrays became role_permissions / user_permissions;
 * they are kept in step here, though access checks read `permissions` by owner directly.
 */

export type RoleName = (typeof ROLE_NAMES)[number];
export type GrantInput = { resource: string; actions: string[] };
export type GrantRow = { id: string; resource: string; actions: string[] };

const tenantIs = (col: typeof roles.tenantId | typeof permissions.tenantId | typeof users.tenantId, tenantId: string | null) =>
  tenantId ? eq(col, tenantId) : isNull(col);

// ── Access checks ────────────────────────────────────────────────────────────────────────

/**
 * Every grant held by this user or this role, in this clinic (or tenant-less when there is no
 * clinic). Ids that aren't 24-hex are ignored, as the Mongo version did.
 */
export async function listGrantedPermissions(
  userId: string,
  roleId: string,
  tenantId: string | null,
  db: DbOrTx = getDb()
): Promise<GrantInput[]> {
  const owners: SQL[] = [];
  if (isHexId(userId)) owners.push(eq(permissions.userId, userId));
  if (isHexId(roleId)) owners.push(eq(permissions.roleId, roleId));
  if (owners.length === 0) return [];
  const tid = tenantId && isHexId(tenantId) ? tenantId : null;
  return db
    .select({ resource: permissions.resource, actions: permissions.actions })
    .from(permissions)
    .where(and(tenantIs(permissions.tenantId, tid), owners.length === 1 ? owners[0] : sql`(${owners[0]} or ${owners[1]})`));
}

// ── Role grants (the /admin/roles editor) ────────────────────────────────────────────────

export async function listRoleGrants(tenantId: string, roleId: string, db: DbOrTx = getDb()): Promise<GrantRow[]> {
  return db
    .select({ id: permissions.id, resource: permissions.resource, actions: permissions.actions })
    .from(permissions)
    .where(and(eq(permissions.tenantId, tenantId), eq(permissions.roleId, roleId)));
}

/**
 * Rewrite part of a role's grants in one transaction: add `create`, delete the rows in `removeIds`.
 * Deleting a permission row also removes its role_permissions link (FK cascade).
 */
export async function replaceRoleGrants(
  tenantId: string,
  roleId: string,
  change: { removeIds: string[]; create: GrantInput[] },
  db: DbOrTx = getDb()
): Promise<void> {
  await db.transaction(async (tx) => {
    if (change.create.length > 0) {
      const rows = change.create.map((g) => ({ id: newId(), tenantId, roleId, resource: g.resource, actions: g.actions }));
      await tx.insert(permissions).values(rows);
      await tx.insert(rolePermissions).values(rows.map((r) => ({ roleId, permissionId: r.id })));
    }
    if (change.removeIds.length > 0) {
      await tx
        .delete(permissions)
        .where(and(eq(permissions.tenantId, tenantId), inArray(permissions.id, change.removeIds)));
    }
  });
}

// ── Roles ────────────────────────────────────────────────────────────────────────────────

export type RoleRecord = typeof roles.$inferSelect;

export async function findTenantRole(tenantId: string, roleId: string, db: DbOrTx = getDb()): Promise<RoleRecord | null> {
  if (!isHexId(roleId)) return null;
  const [row] = await db
    .select()
    .from(roles)
    .where(and(eq(roles.tenantId, tenantId), eq(roles.id, roleId)))
    .limit(1);
  return row ?? null;
}

export async function findTenantRoleByName(tenantId: string, name: string, db: DbOrTx = getDb()): Promise<RoleRecord | null> {
  const [row] = await db
    .select()
    .from(roles)
    .where(and(eq(roles.tenantId, tenantId), sql`${roles.name} = ${name}`))
    .limit(1);
  return row ?? null;
}

/**
 * Create a role with its grants (Permission rows + links). When the clinic already has a role
 * with this name, nothing is written and that role is returned with created: false.
 */
export async function createRoleWithGrants(
  values: { tenantId: string; name: RoleName; displayName: string; description?: string; level?: number; defaultPermissions: GrantInput[] },
  grants: GrantInput[],
  db: DbOrTx = getDb()
): Promise<{ role: RoleRecord; created: boolean }> {
  return db.transaction(async (tx) => {
    const [role] = await tx
      .insert(roles)
      .values({ id: newId(), isActive: true, ...values })
      .onConflictDoNothing({ target: [roles.tenantId, roles.name] })
      .returning();
    if (!role) {
      const existing = await findTenantRoleByName(values.tenantId, values.name, tx);
      if (!existing) throw new Error(`Role ${values.name} conflicted but was not found`);
      return { role: existing, created: false };
    }
    if (grants.length > 0) {
      const rows = grants.map((g) => ({ id: newId(), tenantId: values.tenantId, roleId: role.id, resource: g.resource, actions: g.actions }));
      await tx.insert(permissions).values(rows);
      await tx.insert(rolePermissions).values(rows.map((r) => ({ roleId: role.id, permissionId: r.id })));
    }
    return { role, created: true };
  });
}

export type RoleUpdate = Partial<Pick<RoleRecord, 'displayName' | 'description' | 'level' | 'isActive' | 'defaultPermissions'>>;

export async function updateTenantRole(tenantId: string, roleId: string, updates: RoleUpdate, db: DbOrTx = getDb()) {
  if (!isHexId(roleId)) return null;
  if (Object.keys(updates).length === 0) return findTenantRole(tenantId, roleId, db);
  const [row] = await db
    .update(roles)
    .set(updates)
    .where(and(eq(roles.tenantId, tenantId), eq(roles.id, roleId)))
    .returning();
  return row ?? null;
}

/** How many accounts hold this role (any clinic, as the Mongo check did). */
export async function countUsersWithRole(roleId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(users).where(eq(users.roleId, roleId));
  return row?.n ?? 0;
}

/** Delete a role and its Permission rows. The caller has checked nobody holds it. */
export async function deleteTenantRole(tenantId: string, roleId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(permissions).where(and(eq(permissions.tenantId, tenantId), eq(permissions.roleId, roleId)));
    await tx.delete(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.id, roleId)));
  });
}

/** A role as the API returned it from Mongo: `_id`, with its tenant's Permission rows populated. */
export type RoleJson = Omit<RoleRecord, 'id' | 'description' | 'level' | 'defaultPermissions'> & {
  _id: string;
  description?: string;
  level?: number;
  defaultPermissions: GrantInput[];
  permissions: { _id: string; resource: string; actions: string[] }[];
};

/** The clinic's roles, highest level first, each with its permissions. */
export async function listTenantRolesWithPermissions(tenantId: string, db: DbOrTx = getDb()): Promise<RoleJson[]> {
  const rows = await db
    .select()
    .from(roles)
    .where(eq(roles.tenantId, tenantId))
    .orderBy(sql`${roles.level} desc nulls last`, asc(roles.name));
  return withPermissions(tenantId, rows, db);
}

export async function getTenantRoleWithPermissions(tenantId: string, roleId: string, db: DbOrTx = getDb()): Promise<RoleJson | null> {
  const row = await findTenantRole(tenantId, roleId, db);
  return row ? (await withPermissions(tenantId, [row], db))[0] : null;
}

async function withPermissions(tenantId: string, rows: RoleRecord[], db: DbOrTx): Promise<RoleJson[]> {
  if (rows.length === 0) return [];
  // Through role_permissions, as `populate('permissions')` followed the id array.
  const links = await db
    .select({ roleId: rolePermissions.roleId, id: permissions.id, resource: permissions.resource, actions: permissions.actions })
    .from(rolePermissions)
    .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(and(inArray(rolePermissions.roleId, rows.map((r) => r.id)), eq(permissions.tenantId, tenantId)));
  const byRole = new Map<string, RoleJson['permissions']>();
  for (const l of links) {
    const list = byRole.get(l.roleId) ?? [];
    list.push({ _id: l.id, resource: l.resource, actions: l.actions });
    byRole.set(l.roleId, list);
  }
  return rows.map(({ id, description, level, defaultPermissions, ...rest }) => ({
    _id: id,
    ...rest,
    ...(description != null ? { description } : {}),
    ...(level != null ? { level } : {}),
    defaultPermissions: defaultPermissions ?? [],
    permissions: byRole.get(id) ?? [],
  }));
}

/** True when this account, in this clinic, holds the clinic's admin role. */
export async function isTenantAdmin(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(userId)) return false;
  const [row] = await db
    .select({ one: sql<number>`1` })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(users.id, userId), eq(users.tenantId, tenantId), eq(roles.name, 'admin')))
    .limit(1);
  return !!row;
}

// ── Permission rows (/api/permissions) ───────────────────────────────────────────────────

export type PermissionJson = {
  _id: string;
  tenantId: string | null;
  user?: { _id: string; name: string; email: string };
  role?: { _id: string; name: string; displayName: string };
  resource: string;
  actions: string[];
  createdAt: Date;
  updatedAt: Date;
};

async function permissionsJson(where: SQL, db: DbOrTx): Promise<PermissionJson[]> {
  const rows = await db
    .select({
      id: permissions.id,
      tenantId: permissions.tenantId,
      resource: permissions.resource,
      actions: permissions.actions,
      createdAt: permissions.createdAt,
      updatedAt: permissions.updatedAt,
      userId: users.id,
      userName: users.name,
      userEmail: users.email,
      roleId: roles.id,
      roleName: roles.name,
      roleDisplayName: roles.displayName,
    })
    .from(permissions)
    .leftJoin(users, eq(users.id, permissions.userId))
    .leftJoin(roles, eq(roles.id, permissions.roleId))
    .where(where)
    .orderBy(desc(permissions.createdAt));
  return rows.map((r) => ({
    _id: r.id,
    tenantId: r.tenantId,
    ...(r.userId ? { user: { _id: r.userId, name: r.userName!, email: r.userEmail! } } : {}),
    ...(r.roleId ? { role: { _id: r.roleId, name: r.roleName!, displayName: r.roleDisplayName! } } : {}),
    resource: r.resource,
    actions: r.actions,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));
}

export async function listTenantPermissions(
  tenantId: string,
  filter: { userId?: string; roleId?: string; resource?: string },
  db: DbOrTx = getDb()
): Promise<PermissionJson[]> {
  const conds: SQL[] = [eq(permissions.tenantId, tenantId)];
  if (filter.userId) conds.push(eq(permissions.userId, filter.userId));
  if (filter.roleId) conds.push(eq(permissions.roleId, filter.roleId));
  if (filter.resource) conds.push(eq(permissions.resource, filter.resource));
  return permissionsJson(and(...conds)!, db);
}

export async function getTenantPermission(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<PermissionJson | null> {
  if (!isHexId(id)) return null;
  const [row] = await permissionsJson(and(eq(permissions.tenantId, tenantId), eq(permissions.id, id))!, db);
  return row ?? null;
}

export async function userInTenant(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(userId)) return false;
  const [row] = await db.select({ one: sql<number>`1` }).from(users).where(and(eq(users.tenantId, tenantId), eq(users.id, userId))).limit(1);
  return !!row;
}

export async function roleInTenant(tenantId: string, roleId: string, db: DbOrTx = getDb()): Promise<boolean> {
  return !!(await findTenantRole(tenantId, roleId, db));
}

/** A grant for one user or one role (never both), linked from that owner. */
export async function createTenantPermission(
  tenantId: string,
  owner: { userId: string } | { roleId: string },
  grant: GrantInput,
  db: DbOrTx = getDb()
): Promise<string> {
  const id = newId();
  await db.transaction(async (tx) => {
    await tx.insert(permissions).values({ id, tenantId, ...owner, resource: grant.resource, actions: grant.actions });
    if ('userId' in owner) await tx.insert(userPermissions).values({ userId: owner.userId, permissionId: id });
    else await tx.insert(rolePermissions).values({ roleId: owner.roleId, permissionId: id });
  });
  return id;
}

export async function updateTenantPermission(
  tenantId: string,
  id: string,
  updates: Partial<GrantInput>,
  db: DbOrTx = getDb()
): Promise<boolean> {
  if (!isHexId(id)) return false;
  const set = Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined));
  if (Object.keys(set).length === 0) return !!(await getTenantPermission(tenantId, id, db));
  const rows = await db
    .update(permissions)
    .set(set)
    .where(and(eq(permissions.tenantId, tenantId), eq(permissions.id, id)))
    .returning({ id: permissions.id });
  return rows.length === 1;
}

/**
 * Delete one grant and its owner link. role_permissions cascades; user_permissions has no
 * cascade on permission_id, so that link is removed first. False when not found.
 */
export async function deleteTenantPermission(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(id)) return false;
  return db.transaction(async (tx) => {
    const [own] = await tx
      .select({ id: permissions.id })
      .from(permissions)
      .where(and(eq(permissions.tenantId, tenantId), eq(permissions.id, id)))
      .limit(1);
    if (!own) return false;
    await tx.delete(userPermissions).where(eq(userPermissions.permissionId, id));
    await tx.delete(permissions).where(eq(permissions.id, id));
    return true;
  });
}

// ── /admin/roles page ────────────────────────────────────────────────────────────────────

export async function loadRolesPageRows(tenantId: string, db: DbOrTx = getDb()) {
  const [roleRows, roleGrants, personalGrants, counts] = await Promise.all([
    db
      .select({ id: roles.id, name: roles.name, displayName: roles.displayName, description: roles.description, isActive: roles.isActive })
      .from(roles)
      .where(eq(roles.tenantId, tenantId))
      .orderBy(sql`${roles.level} desc nulls last`, asc(roles.displayName)),
    db
      .select({ id: permissions.id, roleId: permissions.roleId, resource: permissions.resource, actions: permissions.actions })
      .from(permissions)
      .where(and(eq(permissions.tenantId, tenantId), isNotNull(permissions.roleId))),
    db
      .select({ id: permissions.id, userId: permissions.userId, resource: permissions.resource, actions: permissions.actions })
      .from(permissions)
      .where(and(eq(permissions.tenantId, tenantId), isNotNull(permissions.userId))),
    db
      .select({ roleId: users.roleId, n: sql<number>`count(*)::int` })
      .from(users)
      .where(and(eq(users.tenantId, tenantId), ne(users.status, 'inactive')))
      .groupBy(users.roleId),
  ]);
  return { roleRows, roleGrants, personalGrants, counts };
}

/** Name and role of the clinic's open (not closed) accounts among `userIds`. */
export async function listOpenTenantUsers(tenantId: string, userIds: string[], db: DbOrTx = getDb()) {
  if (userIds.length === 0) return [];
  return db
    .select({ id: users.id, name: users.name, roleId: users.roleId })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), inArray(users.id, userIds), ne(users.status, 'inactive')));
}
