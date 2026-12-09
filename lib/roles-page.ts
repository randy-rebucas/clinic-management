import 'server-only';
import { createHash } from 'crypto';
import { isHexId } from '@/lib/db/ids';
import { listOpenTenantUsers, listRoleGrants, loadRolesPageRows } from '@/lib/data/roles';
import {
  ACCESS_KEYS,
  ROLE_NAMES,
  STANDARD_ROLE,
  allowedKeys,
  type PersonalAccess,
  type RoleRow,
  type RolesPage,
} from '@/lib/roles';

export interface GrantDoc {
  id: string;
  resource: string;
  actions?: string[];
}
/** Fingerprint of a role's Permission documents; changes whenever any of them does. */
export function grantsVersion(docs: GrantDoc[]): string {
  const lines = docs.map((d) => `${d.resource}:${[...(d.actions ?? [])].sort().join(',')}`).sort();
  return createHash('sha1').update(lines.join('|')).digest('hex').slice(0, 16);
}

/** Catalogued "resource:action" keys the documents grant. */
export function grantKeys(docs: GrantDoc[]): string[] {
  const keys = new Set<string>();
  for (const d of docs) {
    for (const a of d.actions ?? []) {
      const key = `${d.resource}:${a}`;
      if (ACCESS_KEYS.has(key)) keys.add(key);
    }
  }
  return [...keys].sort();
}

export function loadRoleGrantDocs(tenantId: string, roleId: string): Promise<GrantDoc[]> {
  return listRoleGrants(tenantId, roleId);
}

/**
 * Everything /admin/roles shows: the clinic's roles with how many people hold each and what
 * their Permission documents grant, the standard roles this clinic doesn't have, and people
 * whose own permissions allow more than their role.
 */
export async function loadRolesPage(session: { tenantId?: string | null }): Promise<RolesPage> {
  if (!session.tenantId || !isHexId(session.tenantId)) {
    throw new Error('This account is not linked to a clinic');
  }
  const tenantId = session.tenantId;

  const { roleRows: roles, roleGrants: roleDocs, personalGrants: personalDocs, counts } = await loadRolesPageRows(tenantId);

  const docsByRole = new Map<string, GrantDoc[]>();
  for (const d of roleDocs) {
    const id = String(d.roleId);
    docsByRole.set(id, [...(docsByRole.get(id) ?? []), d]);
  }
  const people = new Map(counts.map((c) => [String(c.roleId), c.n]));

  const rows: RoleRow[] = roles.map((r) => {
    const docs = docsByRole.get(r.id) ?? [];
    return {
      _id: r.id,
      name: r.name,
      displayName: r.displayName?.trim() || STANDARD_ROLE[r.name as keyof typeof STANDARD_ROLE]?.displayName || r.name,
      description: r.description?.trim() || null,
      isActive: r.isActive !== false,
      people: people.get(r.id) ?? 0,
      grants: grantKeys(docs),
      version: grantsVersion(docs),
    };
  });

  const have = new Set(rows.map((r) => r.name));
  const missing = ROLE_NAMES.filter((n) => !have.has(n)).map((name) => ({ name, displayName: STANDARD_ROLE[name].displayName }));

  // Personal permissions: only what goes beyond the person's role, for accounts that aren't closed.
  const docsByUser = new Map<string, GrantDoc[]>();
  for (const d of personalDocs) {
    const id = String(d.userId);
    docsByUser.set(id, [...(docsByUser.get(id) ?? []), d]);
  }
  let personal: PersonalAccess[] = [];
  if (docsByUser.size > 0) {
    const users = await listOpenTenantUsers(tenantId, [...docsByUser.keys()]);
    const byId = new Map(rows.map((r) => [r._id, r]));
    personal = users
      .map((u) => {
        const role = byId.get(u.roleId);
        const roleAllows = role ? allowedKeys(role) : new Set<string>();
        const keys = grantKeys(docsByUser.get(u.id) ?? []).filter((k) => !roleAllows.has(k));
        return { userId: u.id, name: u.name?.trim() || 'Unnamed account', roleId: role?._id ?? null, keys };
      })
      .filter((p) => p.keys.length > 0)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  return { roles: rows, missing, personal };
}
