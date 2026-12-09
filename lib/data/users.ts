import 'server-only';

import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { roles, users } from '@/lib/db/schema';

/**
 * Staff user queries for sign-in, sessions, two-step codes and invites (Postgres).
 * Replaces the User model calls in app/actions/auth.ts, app/lib/dal.ts and app/api/auth/2fa.
 *
 * The Mongoose model hid password, TOTP and invite fields (select:false). Here every function
 * names its columns, and only the ones that need a secret read it.
 *
 * Ids that are not 24-hex never match a row; Mongo threw a CastError for them, which every
 * caller already treated as "not found".
 */

export type UserStatus = 'active' | 'inactive' | 'suspended';

/** Role of a user, from the roles join. role_id is NOT NULL with a FK, so it always resolves. */
const roleColumns = {
  roleId: roles.id,
  roleName: roles.name,
  roleDisplayName: roles.displayName,
};

const isRepExpr = sql<boolean>`${users.medicalRepresentativeProfileId} is not null`;

// ── Sign-in ──────────────────────────────────────────────────────────────────────────────

export type StaffSignInUser = {
  id: string;
  email: string;
  tenantId: string | null;
  status: UserStatus;
  totpEnabled: boolean;
  sessionVersion: number;
  mustSetPassword: boolean;
  roleId: string;
  roleName: string;
  roleDisplayName: string;
  /** Has a medical representative profile (those accounts sign in through the mobile app). */
  isMedicalRep: boolean;
};

export type StaffSignInUserWithSecrets = StaffSignInUser & {
  password: string;
  tempPassword: string | null;
  tempPasswordExpiresAt: Date | null;
};

const signInColumns = {
  id: users.id,
  email: users.email,
  tenantId: users.tenantId,
  status: users.status,
  totpEnabled: users.totpEnabled,
  sessionVersion: users.sessionVersion,
  mustSetPassword: users.mustSetPassword,
  ...roleColumns,
  isMedicalRep: isRepExpr,
};

/**
 * The account a staff sign-in names: (tenant, email), or a tenant-less account when there is
 * no clinic (platform users). `email` must already be lowercased and trimmed.
 */
export async function findStaffUserForSignIn(
  email: string,
  tenantId: string | null,
  db: DbOrTx = getDb()
): Promise<StaffSignInUserWithSecrets | null> {
  if (tenantId !== null && !isHexId(tenantId)) return null;
  const [row] = await db
    .select({
      ...signInColumns,
      password: users.password,
      tempPassword: users.tempPassword,
      tempPasswordExpiresAt: users.tempPasswordExpiresAt,
    })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(users.email, email), tenantId ? eq(users.tenantId, tenantId) : isNull(users.tenantId)))
    .limit(1);
  return (row as StaffSignInUserWithSecrets | undefined) ?? null;
}

/** The same account by id, without secrets (second sign-in step). */
export async function findStaffUserById(userId: string, db: DbOrTx = getDb()): Promise<StaffSignInUser | null> {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select(signInColumns)
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(eq(users.id, userId))
    .limit(1);
  return (row as StaffSignInUser | undefined) ?? null;
}

// ── Session state ────────────────────────────────────────────────────────────────────────

export type UserSessionRow = {
  status: UserStatus;
  sessionVersion: number;
  tenantId: string | null;
  roleId: string;
  roleName: string;
  /** jti of sessions signed out one by one. */
  revokedJtis: string[];
};

/** What every staff request checks its token against (app/lib/dal.ts verifySessionToken). */
export async function getUserSessionRow(userId: string, db: DbOrTx = getDb()): Promise<UserSessionRow | null> {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select({
      status: users.status,
      sessionVersion: users.sessionVersion,
      tenantId: users.tenantId,
      roleId: roles.id,
      roleName: roles.name,
      revokedSessions: users.revokedSessions,
    })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return null;
  const { revokedSessions, ...rest } = row;
  return { ...rest, revokedJtis: (revokedSessions ?? []).map((r) => r.jti) };
}

/** Current session version, or null when there is no such user. */
export async function getUserSessionVersion(userId: string, db: DbOrTx = getDb()): Promise<number | null> {
  if (!isHexId(userId)) return null;
  const [row] = await db.select({ v: users.sessionVersion }).from(users).where(eq(users.id, userId)).limit(1);
  return row ? row.v : null;
}

/** Invalidate every token issued so far. Returns the new version, or null when there is no such user. */
export async function bumpUserSessionVersion(userId: string, db: DbOrTx = getDb()): Promise<number | null> {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .update(users)
    .set({ sessionVersion: sql`${users.sessionVersion} + 1` })
    .where(eq(users.id, userId))
    .returning({ v: users.sessionVersion });
  return row ? row.v : null;
}

/**
 * Sign out one token by its jti. Entries whose token has expired are dropped in the same
 * statement (Mongo needed a $pull then a $push).
 */
export async function addRevokedUserSession(userId: string, jti: string, exp: Date, db: DbOrTx = getDb()): Promise<void> {
  if (!isHexId(userId)) return;
  const entry = JSON.stringify([{ jti, exp: exp.toISOString() }]);
  await db
    .update(users)
    .set({
      revokedSessions: sql`coalesce(
        (select jsonb_agg(e) from jsonb_array_elements(coalesce(${users.revokedSessions}, '[]'::jsonb)) e
          where (e->>'exp')::timestamptz >= now()),
        '[]'::jsonb) || ${entry}::jsonb`,
    })
    .where(eq(users.id, userId));
}

/** The signed-in user for the app shell (name and role label). Never includes secrets. */
export async function getUserSummary(userId: string, db: DbOrTx = getDb()) {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      tenantId: users.tenantId,
      status: users.status,
      totpEnabled: users.totpEnabled,
      lastLogin: users.lastLogin,
      createdAt: users.createdAt,
      ...roleColumns,
    })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

// ── Two-step codes (TOTP) ────────────────────────────────────────────────────────────────

export type UserTotpRow = {
  totpSecret: string | null;
  totpPendingSecret: string | null;
  totpLastUsedStep: number | null;
  totpEnabled: boolean;
};

export async function getUserTotp(userId: string, db: DbOrTx = getDb()): Promise<UserTotpRow | null> {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select({
      totpSecret: users.totpSecret,
      totpPendingSecret: users.totpPendingSecret,
      totpLastUsedStep: users.totpLastUsedStep,
      totpEnabled: users.totpEnabled,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

/** Password hash and 2FA flag, for re-authenticating before a 2FA reset. */
export async function getUserPasswordAndTotp(userId: string, db: DbOrTx = getDb()) {
  if (!isHexId(userId)) return null;
  const [row] = await db
    .select({ password: users.password, totpEnabled: users.totpEnabled })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

/** Record an accepted time step; false when the same or a later step was already used (replay). */
export async function claimTotpStep(userId: string, step: number, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(userId)) return false;
  const rows = await db
    .update(users)
    .set({ totpLastUsedStep: step })
    .where(and(eq(users.id, userId), or(isNull(users.totpLastUsedStep), lt(users.totpLastUsedStep, step))))
    .returning({ id: users.id });
  return rows.length === 1;
}

/** Replace the stored active secret (re-encrypting a legacy plaintext one). */
export async function setTotpSecret(userId: string, sealedSecret: string, db: DbOrTx = getDb()): Promise<void> {
  if (!isHexId(userId)) return;
  await db.update(users).set({ totpSecret: sealedSecret }).where(eq(users.id, userId));
}

/** Store a new enrollment secret; the active 2FA state is unchanged until it is confirmed. */
export async function setPendingTotpSecret(userId: string, sealedSecret: string, db: DbOrTx = getDb()): Promise<void> {
  if (!isHexId(userId)) return;
  await db.update(users).set({ totpPendingSecret: sealedSecret }).where(eq(users.id, userId));
}

/**
 * Make the pending secret the active one and turn 2FA on. Conditional on the pending secret
 * still being `expectedPending`, so a second setup started meanwhile is not confirmed by
 * a code for the first.
 */
export async function confirmTotpEnrollment(
  userId: string,
  expectedPending: string,
  sealedSecret: string,
  step: number,
  db: DbOrTx = getDb()
): Promise<boolean> {
  if (!isHexId(userId)) return false;
  const rows = await db
    .update(users)
    .set({ totpSecret: sealedSecret, totpEnabled: true, totpLastUsedStep: step, totpPendingSecret: null })
    .where(and(eq(users.id, userId), eq(users.totpPendingSecret, expectedPending)))
    .returning({ id: users.id });
  return rows.length === 1;
}

export async function disableTotp(userId: string, db: DbOrTx = getDb()): Promise<void> {
  if (!isHexId(userId)) return;
  await db
    .update(users)
    .set({ totpEnabled: false, totpSecret: null, totpPendingSecret: null, totpLastUsedStep: null })
    .where(eq(users.id, userId));
}

// ── Invites and password resets ──────────────────────────────────────────────────────────

export type InviteUserRow = {
  id: string;
  email: string;
  tenantId: string | null;
  inviteTokenHash: string | null;
  inviteExpiresAt: Date | null;
  isMedicalRep: boolean;
};

export async function findUserByInviteTokenHash(tokenHash: string, db: DbOrTx = getDb()): Promise<InviteUserRow | null> {
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      tenantId: users.tenantId,
      inviteTokenHash: users.inviteTokenHash,
      inviteExpiresAt: users.inviteExpiresAt,
      isMedicalRep: isRepExpr,
    })
    .from(users)
    .where(eq(users.inviteTokenHash, tokenHash))
    .limit(1);
  return (row as InviteUserRow | undefined) ?? null;
}

/**
 * Store the password chosen through an invite/reset link and use the link up. Conditional on
 * the same unexpired token, so two concurrent submissions cannot both succeed.
 */
export async function setPasswordFromInvite(
  userId: string,
  tokenHash: string,
  passwordHash: string,
  db: DbOrTx = getDb()
): Promise<boolean> {
  if (!isHexId(userId)) return false;
  const rows = await db
    .update(users)
    .set({
      password: passwordHash,
      mustSetPassword: false,
      inviteTokenHash: null,
      inviteExpiresAt: null,
      tempPassword: null,
      tempPasswordExpiresAt: null,
    })
    .where(and(eq(users.id, userId), eq(users.inviteTokenHash, tokenHash), sql`${users.inviteExpiresAt} > now()`))
    .returning({ id: users.id });
  return rows.length === 1;
}
