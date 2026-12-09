import 'server-only';

import { and, desc, eq, inArray, ne, or, isNull } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import {
  accountants,
  admins,
  auditLogs,
  doctors,
  medicalTechnologists,
  nurses,
  receptionists,
  roles,
  tenants,
  users,
} from '@/lib/db/schema';
import { PROFILE_COLUMNS } from './users';

/**
 * The signed-in staff member's own account (Postgres): /profile, /settings and /api/account/*.
 * Replaces the User / profile / AuditLog model calls in lib/account.ts and app/api/account.
 */

/** Staff profiles a person can edit their own name, title and phone on. */
export const OWN_PROFILE_TABLES = {
  adminProfile: admins,
  doctorProfile: doctors,
  nurseProfile: nurses,
  receptionistProfile: receptionists,
  accountantProfile: accountants,
  medicalTechnologistProfile: medicalTechnologists,
} as const;
export type OwnProfileField = keyof typeof OWN_PROFILE_TABLES;
export const OWN_PROFILE_FIELDS = Object.keys(OWN_PROFILE_TABLES) as OwnProfileField[];

const ownProfileColumns = Object.fromEntries(OWN_PROFILE_FIELDS.map((f) => [f, PROFILE_COLUMNS[f]])) as {
  [K in OwnProfileField]: (typeof PROFILE_COLUMNS)[K];
};

export type AccountRow = {
  id: string;
  name: string;
  email: string;
  roleName: string;
  roleDisplayName: string;
  clinicName: string | null;
  clinicDisplayName: string | null;
  totpEnabled: boolean;
  createdAt: Date;
} & Record<OwnProfileField, string | null>;

export async function loadAccountRow(userId: string, db: DbOrTx = getDb()): Promise<AccountRow | null> {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      roleName: roles.name,
      roleDisplayName: roles.displayName,
      clinicName: tenants.name,
      clinicDisplayName: tenants.displayName,
      totpEnabled: users.totpEnabled,
      createdAt: users.createdAt,
      ...ownProfileColumns,
    })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .leftJoin(tenants, eq(tenants.id, users.tenantId))
    .where(eq(users.id, userId))
    .limit(1);
  return (row as AccountRow | undefined) ?? null;
}

export type OwnProfile = { id: string; firstName: string; lastName: string; phone: string | null; title: string | null };

export async function getOwnProfile(field: OwnProfileField, profileId: string, db: DbOrTx = getDb()): Promise<OwnProfile | null> {
  const t = OWN_PROFILE_TABLES[field];
  const [row] = await db
    .select({ id: t.id, firstName: t.firstName, lastName: t.lastName, phone: t.phone, title: t.title })
    .from(t)
    .where(eq(t.id, profileId))
    .limit(1);
  return row ?? null;
}

/** Save the person's own name (and, with a profile, its name, title and phone) together. */
export async function saveOwnProfile(
  userId: string,
  name: string,
  profile: { field: OwnProfileField; id: string; firstName: string; lastName: string; title: string | null; phone: string | null } | null,
  db: DbOrTx = getDb()
): Promise<void> {
  await db.transaction(async (tx) => {
    if (profile) {
      const t = OWN_PROFILE_TABLES[profile.field];
      await tx
        .update(t)
        .set({ firstName: profile.firstName, lastName: profile.lastName, title: profile.title, phone: profile.phone } as never)
        .where(eq(t.id, profile.id));
    }
    await tx.update(users).set({ name }).where(eq(users.id, userId));
  });
}

/** Password hash and the details the password policy checks against. */
export async function getOwnPassword(userId: string, db: DbOrTx = getDb()) {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select({ password: users.password, email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

/**
 * Store a password the person chose. A set-password link still in their inbox dies with the old
 * password, and an admin-issued temporary password stops being shown on the staff list.
 */
export async function setOwnPassword(userId: string, passwordHash: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(users)
    .set({ password: passwordHash, inviteTokenHash: null, inviteExpiresAt: null, tempPassword: null, tempPasswordExpiresAt: null })
    .where(eq(users.id, userId));
}

/** The person's own recent sign-ins and password changes, newest first. */
export async function listOwnSignInActivity(userId: string, limit: number, db: DbOrTx = getDb()) {
  if (!isHexId(userId)) return [];
  return db
    .select({ id: auditLogs.id, action: auditLogs.action, at: auditLogs.timestamp, ipAddress: auditLogs.ipAddress, userAgent: auditLogs.userAgent })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.userId, userId),
        inArray(auditLogs.action, ['login', 'password_change']),
        // success: { $ne: false } also matched entries without the field.
        or(ne(auditLogs.success, false), isNull(auditLogs.success))
      )
    )
    .orderBy(desc(auditLogs.timestamp))
    .limit(limit);
}
