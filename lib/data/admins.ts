import 'server-only';

import { and, eq, isNull } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { admins, roles, users } from '@/lib/db/schema';
import { isHexId } from '@/lib/db/ids';

/**
 * Clinic admin profiles (Postgres). Replaces models/Admin for the admin check; the profile is
 * created with the clinic (tenant onboarding).
 */

/** Whether an active admin profile with this email exists in the clinic (null: tenant-less). */
export async function hasActiveAdminProfile(email: string, tenantId: string | null, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db
    .select({ id: admins.id })
    .from(admins)
    .where(
      and(
        eq(admins.email, email.toLowerCase().trim()),
        eq(admins.status, 'active'),
        tenantId ? eq(admins.tenantId, tenantId) : isNull(admins.tenantId)
      )
    )
    .limit(1);
  return !!row;
}

/** A login's email, clinic and role (name and clinic), for the admin check. */
export async function getAccountWithRole(
  userId: string,
  db: DbOrTx = getDb()
): Promise<{ email: string; tenantId: string | null; roleName: string | null; roleTenantId: string | null } | null> {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select({ email: users.email, tenantId: users.tenantId, roleName: roles.name, roleTenantId: roles.tenantId })
    .from(users)
    .leftJoin(roles, eq(roles.id, users.roleId))
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}
