import 'server-only';

import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Tx } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { roles, users } from '@/lib/db/schema';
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
 * The login account behind a profile (staff, doctor, admin), made in the same transaction as the
 * profile. Replaces the post-save hook in models/staff-user-link.ts (ensureStaffUser).
 *
 * The hook ran after the profile was saved and never blocked it. Here the account step runs in a
 * savepoint, so if it fails the profile is still saved without an account, as before.
 */

export type PresetPassword = { passwordHash: string; sealed: string };

export type ProfileAccountResult = {
  account: TenantAccount | null;
  /** A new account was made (rather than an existing one linked). */
  created: boolean;
};

/** The profile columns the account step reads. */
export type AccountProfile = { id: string; firstName: string; lastName: string; email: string; status: string };

/**
 * The clinic's role by name, else a tenant-less system role, else (for a clinic onboarded before
 * the role existed) the standard role, created now. Never another clinic's role.
 */
async function roleForProfile(tx: Tx, tenantId: string, name: string): Promise<string | null> {
  const [own] = await tx.select({ id: roles.id }).from(roles).where(and(eq(roles.tenantId, tenantId), sql`${roles.name} = ${name}`)).limit(1);
  if (own) return own.id;
  const [system] = await tx.select({ id: roles.id }).from(roles).where(and(isNull(roles.tenantId), sql`${roles.name} = ${name}`)).limit(1);
  if (system) return system.id;
  return (await findOrCreateStandardRole(tenantId, name, tx))?.id ?? null;
}

/**
 * Link or create the login account for a profile just inserted in `tx`:
 * 1. an account already linked to the profile: kept;
 * 2. an account of this clinic with the same email and no profile yet: linked;
 * 3. otherwise a new account with `roleName`, and either an invite or `preset`.
 * Returns the invite token to email after commit (see sendAccountInvite), if one was made.
 */
export async function ensureProfileAccount(
  tx: Tx,
  options: { tenantId: string; profileKey: ProfileColumnKey; roleName: string; profile: AccountProfile; preset?: PresetPassword }
): Promise<ProfileAccountResult & { inviteToken: string | null }> {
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
      console.warn(`[accounts] ${email} already has another profile; not linked to ${profileKey} ${profile.id}`);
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
        console.warn(`[accounts] Role "${roleName}" not found; no account created for ${profileKey} ${profile.id}`);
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
    console.error(`[accounts] Could not create the account for ${profileKey} ${profile.id}:`, (error as Error)?.message);
    return { account: null, created: false, inviteToken: null };
  }
}

/** Email the set-password invite for a new account, after commit, without blocking the caller. */
export function sendAccountInvite(tenantId: string, result: ProfileAccountResult & { inviteToken: string | null }): void {
  if (!result.inviteToken || !result.account) return;
  const { email, name } = result.account;
  void sendSetPasswordEmail({ email, name, token: result.inviteToken, tenantId, kind: 'invite' }).catch(() => undefined);
}
