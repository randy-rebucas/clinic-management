import { DEFAULT_ROLE_PERMISSIONS } from '@/lib/permissions';
import { STANDARD_ROLE, isStandardRole, type StandardRole } from '@/lib/roles';
import { createRoleWithGrants, findTenantRoleByName, type RoleRecord } from '@/lib/data/roles';
import type { DbOrTx } from '@/lib/db';

/** A role row with the Mongo-era `_id` alias, which callers (staff-user-link) still read. */
export type StandardRoleRecord = RoleRecord & { _id: string };

const withId = (role: RoleRecord): StandardRoleRecord => ({ ...role, _id: role.id });

/**
 * Give a clinic one of the standard roles with the standard access for its kind (what a new
 * clinic is onboarded with). If the clinic already has it, that role is returned unchanged.
 */
export async function createStandardRole(
  tenantId: string | { toString(): string },
  name: StandardRole,
  overrides: { displayName?: string; description?: string } = {},
  db?: DbOrTx
): Promise<{ role: StandardRoleRecord; created: boolean }> {
  const standard = STANDARD_ROLE[name];
  const access = DEFAULT_ROLE_PERMISSIONS[name] ?? [];
  const { role, created } = await createRoleWithGrants(
    {
      tenantId: String(tenantId),
      name,
      displayName: overrides.displayName || standard.displayName,
      description: overrides.description || standard.description,
      level: standard.level,
      defaultPermissions: access,
    },
    access,
    db
  );
  return { role: withId(role), created };
}

/**
 * The clinic's role by name, adding it first when it is a standard role the clinic doesn't have
 * yet (a clinic onboarded before that role existed).
 */
export async function findOrCreateStandardRole(
  tenantId: string | { toString(): string },
  name: string,
  db?: DbOrTx
): Promise<StandardRoleRecord | null> {
  const role = await findTenantRoleByName(String(tenantId), name, db);
  if (role) return withId(role);
  if (!isStandardRole(name)) return null;
  return (await createStandardRole(tenantId, name, {}, db)).role;
}
