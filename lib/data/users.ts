import 'server-only';

import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { likeText } from '@/lib/db/search';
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

// ── Account management (/admin/users, /admin/staff) ──────────────────────────────────────

/** users.<x>_profile_id by the Mongo field name the API and lib/users use. */
export const PROFILE_COLUMNS = {
  adminProfile: users.adminProfileId,
  doctorProfile: users.doctorProfileId,
  nurseProfile: users.nurseProfileId,
  receptionistProfile: users.receptionistProfileId,
  accountantProfile: users.accountantProfileId,
  medicalTechnologistProfile: users.medicalTechnologistProfileId,
  medicalRepresentativeProfile: users.medicalRepresentativeProfileId,
} as const;
export type ProfileColumnKey = keyof typeof PROFILE_COLUMNS;

const PROFILE_KEY_LIST = Object.keys(PROFILE_COLUMNS) as ProfileColumnKey[];

/** Which profile an account row is linked to, from its profile id columns. */
export function linkedProfile(row: Partial<Record<ProfileColumnKey, string | null>>): { key: ProfileColumnKey; id: string } | null {
  const key = PROFILE_KEY_LIST.find((k) => row[k]);
  return key ? { key, id: row[key]! } : null;
}

const profileColumns = Object.fromEntries(PROFILE_KEY_LIST.map((k) => [k, PROFILE_COLUMNS[k]])) as {
  [K in ProfileColumnKey]: (typeof PROFILE_COLUMNS)[K];
};

/** Account fields the staff and users pages read, plus the profile links. Never secrets. */
const accountColumns = {
  id: users.id,
  name: users.name,
  email: users.email,
  tenantId: users.tenantId,
  roleId: users.roleId,
  status: users.status,
  mustSetPassword: users.mustSetPassword,
  inviteExpiresAt: users.inviteExpiresAt,
  totpEnabled: users.totpEnabled,
  lastLogin: users.lastLogin,
  createdAt: users.createdAt,
  ...profileColumns,
};

export type TenantAccount = {
  id: string;
  name: string;
  email: string;
  tenantId: string | null;
  roleId: string;
  status: UserStatus;
  mustSetPassword: boolean;
  inviteExpiresAt: Date | null;
  totpEnabled: boolean;
  lastLogin: Date | null;
  createdAt: Date;
} & Record<ProfileColumnKey, string | null>;

/** One account of this clinic by id, or by the profile it is linked to. */
export async function findTenantAccount(
  tenantId: string,
  by: { id: string } | { profile: ProfileColumnKey; profileId: string },
  db: DbOrTx = getDb()
): Promise<TenantAccount | null> {
  const target = 'id' in by ? by.id : by.profileId;
  if (!isHexId(target)) return null;
  const match = 'id' in by ? eq(users.id, by.id) : eq(PROFILE_COLUMNS[by.profile], by.profileId);
  const [row] = await db.select(accountColumns).from(users).where(and(eq(users.tenantId, tenantId), match)).limit(1);
  return (row as TenantAccount | undefined) ?? null;
}

/** The accounts linked to any of these profiles (one profile kind), with their temporary passwords. */
export async function listAccountsForProfiles(
  tenantId: string,
  profile: ProfileColumnKey,
  profileIds: string[],
  db: DbOrTx = getDb()
): Promise<(TenantAccount & { tempPassword: string | null; tempPasswordExpiresAt: Date | null })[]> {
  if (profileIds.length === 0) return [];
  const rows = await db
    .select({ ...accountColumns, tempPassword: users.tempPassword, tempPasswordExpiresAt: users.tempPasswordExpiresAt })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), inArray(PROFILE_COLUMNS[profile], profileIds)));
  return rows as (TenantAccount & { tempPassword: string | null; tempPasswordExpiresAt: Date | null })[];
}

/** Any account with this email, in any clinic (emails must not be reused across clinics). */
export async function findAccountByEmail(email: string, db: DbOrTx = getDb()): Promise<TenantAccount | null> {
  const [row] = await db.select(accountColumns).from(users).where(eq(users.email, email)).limit(1);
  return (row as TenantAccount | undefined) ?? null;
}

/** Accounts counted against the plan: every account in the clinic that isn't closed. */
export async function countOpenTenantUsers(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), ne(users.status, 'inactive')));
  return row?.n ?? 0;
}

export type UserShowFilter = 'active' | 'invited' | 'invite-expired' | 'suspended' | 'inactive' | 'idle' | 'no-two-step';

/** SQL for the /admin/users "Show" choice (lib/users.ts userShowFilter, in Postgres). */
export function userShowWhere(show: UserShowFilter, idleDays: number, now: Date = new Date()): SQL {
  const idleBefore = new Date(now.getTime() - idleDays * 24 * 60 * 60 * 1000);
  const active = eq(users.status, 'active');
  const hasPassword = eq(users.mustSetPassword, false);
  switch (show) {
    case 'active':
      return and(active, hasPassword)!;
    case 'invited':
      return and(active, eq(users.mustSetPassword, true), or(gte(users.inviteExpiresAt, now), isNull(users.inviteExpiresAt)))!;
    case 'invite-expired':
      return and(active, eq(users.mustSetPassword, true), lt(users.inviteExpiresAt, now))!;
    case 'suspended':
      return eq(users.status, 'suspended');
    case 'inactive':
      return eq(users.status, 'inactive');
    case 'idle':
      return and(active, hasPassword, or(lt(users.lastLogin, idleBefore), and(isNull(users.lastLogin), lt(users.createdAt, idleBefore))))!;
    case 'no-two-step':
      return and(ne(users.status, 'inactive'), hasPassword, eq(users.totpEnabled, false))!;
  }
}

/** Escape LIKE wildcards so a search box matches text literally. */

export type TenantUserListRow = TenantAccount & { role: { id: string; name: string; displayName: string } | null };

/** The /admin/users list: filtered, sorted, paged, with the role (this clinic's roles only). */
export async function listTenantUsers(
  tenantId: string,
  options: {
    status?: UserStatus;
    show?: { filter: UserShowFilter; idleDays: number };
    roleId?: string;
    search?: string;
    sort: 'name' | 'last-sign-in' | 'newest';
    page: number;
    limit: number;
  },
  db: DbOrTx = getDb()
): Promise<{ rows: TenantUserListRow[]; total: number }> {
  const conds: SQL[] = [eq(users.tenantId, tenantId)];
  if (options.status) conds.push(eq(users.status, options.status));
  if (options.show) conds.push(userShowWhere(options.show.filter, options.show.idleDays));
  if (options.roleId) conds.push(eq(users.roleId, options.roleId));
  if (options.search) {
    const q = likeText(options.search);
    conds.push(or(sql`${users.name} ilike ${q}`, sql`${users.email} ilike ${q}`)!);
  }
  const where = and(...conds)!;
  const byName = sql`lower(${users.name})`;
  const order =
    options.sort === 'last-sign-in'
      ? [sql`${users.lastLogin} asc nulls first`, asc(byName)]
      : options.sort === 'newest'
        ? [desc(users.createdAt)]
        : [asc(byName)];

  const [rows, [count]] = await Promise.all([
    db
      .select({ ...accountColumns, roleRowId: roles.id, roleName: roles.name, roleDisplayName: roles.displayName })
      .from(users)
      // The role only counts when it is this clinic's (Mongo populated it with a tenant match).
      .leftJoin(roles, and(eq(roles.id, users.roleId), eq(roles.tenantId, tenantId)))
      .where(where)
      .orderBy(...order)
      .limit(options.limit)
      .offset((options.page - 1) * options.limit),
    db.select({ n: sql<number>`count(*)::int` }).from(users).where(where),
  ]);
  return {
    rows: rows.map(({ roleRowId, roleName, roleDisplayName, ...u }) => ({
      ...(u as TenantAccount),
      role: roleRowId ? { id: roleRowId, name: roleName!, displayName: roleDisplayName! } : null,
    })),
    total: count?.n ?? 0,
  };
}

/** Counts for /admin/users insights, all in one round trip. */
export async function tenantUserFigures(tenantId: string, idleDays: number, now: Date = new Date(), db: DbOrTx = getDb()) {
  const live = and(eq(users.tenantId, tenantId), ne(users.status, 'inactive'))!;
  const signedUp = and(live, eq(users.mustSetPassword, false))!;
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const n = (cond: SQL) => sql<number>`count(*) filter (where ${cond})::int`;
  const shows: UserShowFilter[] = ['active', 'invited', 'invite-expired', 'suspended', 'inactive', 'idle'];
  const [row] = await db
    .select({
      ...Object.fromEntries(shows.map((s) => [s, n(userShowWhere(s, idleDays, now))])),
      twoStepOn: n(and(signedUp, eq(users.totpEnabled, true))!),
      twoStepTotal: n(signedUp),
      adminsWithout: n(and(signedUp, eq(users.totpEnabled, false), sql`${roles.name} = 'admin'`)!),
      signedInWeek: n(and(live, gte(users.lastLogin, weekAgo))!),
    })
    .from(users)
    .leftJoin(roles, and(eq(roles.id, users.roleId), eq(roles.tenantId, tenantId)))
    .where(eq(users.tenantId, tenantId));
  const perRole = await db
    .select({ roleId: users.roleId, n: sql<number>`count(*)::int` })
    .from(users)
    .where(live)
    .groupBy(users.roleId);
  return { counts: row as Record<string, number>, perRole };
}

export async function createTenantUser(
  values: { tenantId: string; name: string; email: string; passwordHash: string; roleId: string; status: UserStatus },
  db: DbOrTx = getDb()
): Promise<TenantAccount> {
  const [row] = await db
    .insert(users)
    .values({
      id: newId(),
      tenantId: values.tenantId,
      name: values.name,
      email: values.email,
      password: values.passwordHash,
      roleId: values.roleId,
      status: values.status,
    })
    .returning(accountColumns);
  return row as TenantAccount;
}

/** Change an account's role, status, name or email. Null when it isn't this clinic's. */
export async function updateTenantAccount(
  tenantId: string,
  userId: string,
  set: Partial<{ roleId: string; status: UserStatus; name: string; email: string }>,
  db: DbOrTx = getDb()
): Promise<TenantAccount | null> {
  if (!isHexId(userId) || Object.keys(set).length === 0) return null;
  const [row] = await db
    .update(users)
    .set(set)
    .where(and(eq(users.tenantId, tenantId), eq(users.id, userId)))
    .returning(accountColumns);
  return (row as TenantAccount | undefined) ?? null;
}

/** Issue a new set-password link; the previous one stops working. */
export async function setAccountInvite(
  tenantId: string,
  userId: string,
  invite: { inviteTokenHash: string; inviteExpiresAt: Date },
  db: DbOrTx = getDb()
): Promise<TenantAccount | null> {
  const [row] = await db
    .update(users)
    .set(invite)
    .where(and(eq(users.tenantId, tenantId), eq(users.id, userId)))
    .returning(accountColumns);
  return (row as TenantAccount | undefined) ?? null;
}

/** An admin-made temporary password: usable at once, readable by admins (sealed) until replaced. */
export async function setTemporaryPassword(
  tenantId: string,
  userId: string,
  values: { passwordHash: string; sealed: string; expiresAt: Date },
  db: DbOrTx = getDb()
): Promise<boolean> {
  const rows = await db
    .update(users)
    .set({
      password: values.passwordHash,
      mustSetPassword: false,
      tempPassword: values.sealed,
      tempPasswordExpiresAt: values.expiresAt,
      inviteTokenHash: null,
      inviteExpiresAt: null,
    })
    .where(and(eq(users.tenantId, tenantId), eq(users.id, userId)))
    .returning({ id: users.id });
  return rows.length === 1;
}

export async function deleteTenantAccount(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.delete(users).where(and(eq(users.tenantId, tenantId), eq(users.id, userId)));
}

/** Display names of these accounts, by id (unknown or nameless ids are left out). */
export async function userNames(ids: string[], db: DbOrTx = getDb()): Promise<Map<string, string>> {
  const valid = [...new Set(ids)].filter(isHexId);
  if (!valid.length) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, valid));
  return new Map(rows.filter((r) => r.name).map((r) => [r.id, r.name as string]));
}

/**
 * Active accounts of this clinic holding one of these role names (the clinic's own role or a
 * system one), up to 200, as { _id, name, email }. Automations use it to reach admins and others.
 */
export async function tenantStaffByRole(
  tenantId: string,
  roleNames: string[],
  db: DbOrTx = getDb()
): Promise<{ _id: string; name: string; email: string }[]> {
  if (!roleNames.length || !isHexId(tenantId.toLowerCase())) return [];
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(
      and(
        eq(users.tenantId, tenantId.toLowerCase()),
        eq(users.status, 'active'),
        inArray(roles.name, roleNames as (typeof roles.$inferSelect)['name'][]),
        or(eq(roles.tenantId, tenantId.toLowerCase()), isNull(roles.tenantId))
      )
    )
    .orderBy(asc(users.id))
    .limit(200);
  return rows.map((r) => ({ _id: r.id, name: r.name, email: r.email }));
}
