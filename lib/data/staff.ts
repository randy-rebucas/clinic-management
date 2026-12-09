import 'server-only';

import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { getDb, type DbOrTx, type Tx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { accountants, medicalTechnologists, nurses, receptionists, roles, users } from '@/lib/db/schema';
import { findOrCreateStandardRole } from '@/lib/standard-roles';
import {
  generateInviteToken,
  inviteUpdate,
  randomUnusablePasswordHash,
  sendSetPasswordEmail,
  tempPasswordExpiry,
} from '@/lib/user-invite';
import { findTenantAccount, PROFILE_COLUMNS, type ProfileColumnKey, type TenantAccount } from './users';

/**
 * Staff profiles (nurses, receptionists, accountants, medical technologists) and their login
 * accounts (Postgres). Replaces the profile models and their post-save hook
 * (models/staff-user-link.ts ensureStaffUser) for /admin/staff.
 *
 * The hook ran after the profile was saved and never blocked it. Here the profile and its
 * account are written in one transaction; the account step runs in a savepoint, so if it fails
 * the profile is still saved without an account, as before. The invite email goes after commit.
 */

export const STAFF_TABLES = {
  nurse: nurses,
  receptionist: receptionists,
  accountant: accountants,
  'medical-technologist': medicalTechnologists,
} as const;
export type StaffKind = keyof typeof STAFF_TABLES;

const PROFILE_KEY: Record<StaffKind, ProfileColumnKey> = {
  nurse: 'nurseProfile',
  receptionist: 'receptionistProfile',
  accountant: 'accountantProfile',
  'medical-technologist': 'medicalTechnologistProfile',
};

export const staffProfileKey = (kind: StaffKind) => PROFILE_KEY[kind];

/** Every column a staff page shows: all but internal notes and performance figures. */
export type StaffProfile = {
  id: string;
  tenantId: string | null;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  title: string | null;
  employeeId: string | null;
  department: string | null;
  specialization?: string | null;
  licenseNumber?: string | null;
  certification?: string | null;
  address: string | null;
  hireDate: Date | null;
  status: 'active' | 'inactive' | 'on-leave';
  createdAt: Date;
  updatedAt: Date;
} & Record<string, unknown>;

function strip<T extends Record<string, unknown>>(row: T): StaffProfile {
  const { internalNotes: _n, performanceMetrics: _m, ...rest } = row as Record<string, unknown>;
  return rest as StaffProfile;
}

export async function listStaffProfiles(tenantId: string, kind: StaffKind, limit: number, db: DbOrTx = getDb()): Promise<StaffProfile[]> {
  const t = STAFF_TABLES[kind];
  const rows = await db
    .select()
    .from(t)
    .where(eq(t.tenantId, tenantId))
    .orderBy(asc(t.lastName), asc(t.firstName))
    .limit(limit);
  return rows.map((r) => strip(r));
}

export async function getStaffProfile(tenantId: string, kind: StaffKind, id: string, db: DbOrTx = getDb()): Promise<StaffProfile | null> {
  if (!isHexId(id)) return null;
  const t = STAFF_TABLES[kind];
  const [row] = await db.select().from(t).where(and(eq(t.tenantId, tenantId), eq(t.id, id))).limit(1);
  return row ? strip(row) : null;
}

/** Set (value) or clear (null) profile fields. Returns the updated row, or null when not found. */
export async function updateStaffProfile(
  tenantId: string,
  kind: StaffKind,
  id: string,
  set: Record<string, unknown>,
  db: DbOrTx = getDb()
): Promise<StaffProfile | null> {
  if (!isHexId(id)) return null;
  const t = STAFF_TABLES[kind];
  if (Object.keys(set).length === 0) return getStaffProfile(tenantId, kind, id, db);
  const [row] = await db
    .update(t)
    .set(set as never)
    .where(and(eq(t.tenantId, tenantId), eq(t.id, id)))
    .returning();
  return row ? strip(row) : null;
}

/** Remove a profile added by mistake, with its never-used account (the caller checked that). */
export async function deleteStaffProfile(
  tenantId: string,
  kind: StaffKind,
  id: string,
  accountId: string | null,
  db: DbOrTx = getDb()
): Promise<void> {
  const t = STAFF_TABLES[kind];
  await db.transaction(async (tx) => {
    // The account points at the profile (FK), so it goes first.
    if (accountId) await tx.delete(users).where(and(eq(users.tenantId, tenantId), eq(users.id, accountId)));
    await tx.delete(t).where(and(eq(t.tenantId, tenantId), eq(t.id, id)));
  });
}

// ── Creating a staff member with their login account ─────────────────────────────────────

export type PresetPassword = { passwordHash: string; sealed: string };

export type StaffAccountResult = {
  account: TenantAccount | null;
  /** A new account was made (rather than an existing one linked). */
  created: boolean;
};

/**
 * The clinic's role by name, else a tenant-less system role, else (for a clinic onboarded before
 * the role existed) the standard role, created now. Never another clinic's role.
 */
async function roleForProfile(tx: Tx, tenantId: string, name: string): Promise<string | null> {
  const [own] = await tx.select({ id: roles.id }).from(roles).where(and(eq(roles.tenantId, tenantId), sql`${roles.name} = ${name}`)).limit(1);
  if (own) return own.id;
  const [system] = await tx.select({ id: roles.id }).from(roles).where(and(isNull(roles.tenantId), sql`${roles.name} = ${name}`)).limit(1);
  if (system) return system.id;
  return (await findOrCreateStandardRole(tenantId, name))?.id ?? null;
}

/**
 * Link or create the login account for a profile just inserted in `tx`:
 * 1. an account already linked to the profile: kept;
 * 2. an account of this clinic with the same email and no profile yet: linked;
 * 3. otherwise a new account with the role for this kind, and either an invite or `preset`.
 * Returns the invite token to email after commit, if one was made.
 */
async function ensureStaffAccount(
  tx: Tx,
  options: { tenantId: string; profileKey: ProfileColumnKey; roleName: string; profile: StaffProfile; preset?: PresetPassword }
): Promise<StaffAccountResult & { inviteToken: string | null }> {
  const { tenantId, profileKey, roleName, profile, preset } = options;

  const linked = await findTenantAccount(tenantId, { profile: profileKey, profileId: profile.id }, tx);
  if (linked) return { account: linked, created: false, inviteToken: null };

  const email = profile.email.toLowerCase().trim();
  const [existing] = await tx
    .select({ id: users.id, ...PROFILE_COLUMNS })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.email, email)))
    .limit(1);
  if (existing) {
    // An account holds one profile (users_single_profile_chk); the hook's save failed the same way.
    const hasOther = Object.entries(existing).some(([k, v]) => k !== 'id' && v);
    if (hasOther) {
      console.warn(`[staff] ${email} already has another profile; not linked to ${profileKey} ${profile.id}`);
      return { account: null, created: false, inviteToken: null };
    }
    await tx
      .update(users)
      .set({ [`${profileKey}Id`]: profile.id } as Partial<typeof users.$inferInsert>)
      .where(eq(users.id, existing.id));
    return { account: await findTenantAccount(tenantId, { id: existing.id }, tx), created: false, inviteToken: null };
  }

  try {
    return await tx.transaction(async (sp) => {
      const roleId = await roleForProfile(sp, tenantId, roleName);
      if (!roleId) {
        console.warn(`[staff] Role "${roleName}" not found; no account created for ${profileKey} ${profile.id}`);
        return { account: null, created: false, inviteToken: null };
      }
      let inviteToken: string | null = null;
      let credentials: Partial<typeof users.$inferInsert>;
      if (preset) {
        credentials = { password: preset.passwordHash, mustSetPassword: false, tempPassword: preset.sealed, tempPasswordExpiresAt: tempPasswordExpiry() };
      } else {
        const invite = generateInviteToken();
        inviteToken = invite.token;
        credentials = { password: await randomUnusablePasswordHash(), mustSetPassword: true, ...inviteUpdate(invite) };
      }
      const id = newId();
      await sp.insert(users).values({
        id,
        tenantId,
        name: `${profile.firstName} ${profile.lastName}`.trim(),
        email,
        password: credentials.password!,
        ...credentials,
        roleId,
        [`${profileKey}Id`]: profile.id,
        status: profile.status === 'active' ? 'active' : 'inactive',
      } as typeof users.$inferInsert);
      return { account: await findTenantAccount(tenantId, { id }, sp), created: true, inviteToken };
    });
  } catch (error) {
    // Never block saving the profile because the account could not be created.
    console.error(`[staff] Could not create the account for ${profileKey} ${profile.id}:`, (error as Error)?.message);
    return { account: null, created: false, inviteToken: null };
  }
}

/**
 * Add a staff member and their login account in one transaction, then email the set-password
 * invite (new accounts without `preset` only). Throws on a duplicate profile email (23505).
 */
export async function createStaffMember(
  tenantId: string,
  kind: StaffKind,
  values: Record<string, unknown> & { firstName: string; lastName: string; email: string },
  options: { preset?: PresetPassword } = {},
  db: DbOrTx = getDb()
): Promise<{ profile: StaffProfile } & StaffAccountResult> {
  const t = STAFF_TABLES[kind];
  const result = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(t)
      .values({ ...values, id: newId(), tenantId } as never)
      .returning();
    const profile = strip(row as Record<string, unknown>);
    const account = await ensureStaffAccount(tx, {
      tenantId,
      profileKey: PROFILE_KEY[kind],
      roleName: kind,
      profile,
      preset: options.preset,
    });
    return { profile, ...account };
  });

  if (result.inviteToken && result.account) {
    const { email, name } = result.account;
    void sendSetPasswordEmail({ email, name, token: result.inviteToken, tenantId, kind: 'invite' }).catch(() => undefined);
  }
  const { inviteToken: _t, ...rest } = result;
  return rest;
}
