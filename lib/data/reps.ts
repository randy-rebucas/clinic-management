import 'server-only';

import { and, asc, count, desc, eq, getTableColumns, gt, gte, ilike, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { likeText } from '@/lib/db/search';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import {
  clinicSponsorships,
  clinicSponsorshipPayments,
  medicalRepresentativePayments,
  medicalRepresentatives,
  medicalRepresentativeVisitProducts,
  medicalRepresentativeVisits,
  products,
  repAccessRequests,
  repAiUsages,
  repAppSignups,
  repReferralCodes,
  repTeamManagers,
  repTeamPayments,
  repTeams,
  repTenants,
  roles,
  tenants,
  users,
  type RepAppSignupFields,
} from '@/lib/db/schema';
import { STANDARD_ROLE } from '@/lib/roles';
import { DEFAULT_ROLE_PERMISSIONS } from '@/lib/permissions';
import { generateInviteToken, inviteUpdate, randomUnusablePasswordHash, sendSetPasswordEmail } from '@/lib/user-invite';
import { repProfileWhere, type RepOwner } from './rep-common';

/**
 * The rep app's account side on Postgres: rep profiles (medical_representatives + rep_tenants +
 * medical_representative_payments), their login accounts, teams, referral codes, AI usage, app
 * sign-ups and clinic access requests. Replaces the MedicalRepresentative, RepTeam,
 * RepReferralCode, RepAiUsage, RepAppSignup and RepAccessRequest model calls of the rep routes and
 * lib/rep-*.ts. Notes: docs/postgres-migration/reps.md.
 *
 * API shape: what Mongoose `.lean()` gave (`_id`, `tenantIds`, `userId`, the nested
 * `subscription`, `performanceMetrics` and `teamInvite` objects rebuilt from their columns).
 */

export type RepRow = typeof medicalRepresentatives.$inferSelect;

/** Every column but the photo (an inline data URI up to 2 MB), which reads as null. For lists. */
const { profileImage: _profileImage, ...repWithoutPhoto } = getTableColumns(medicalRepresentatives);
const repColumnsWithoutPhoto = { ...repWithoutPhoto, profileImage: sql<string | null>`null` };
export type RepDoc = Record<string, any> & { _id: string; tenantIds: string[] };
type PaymentRow = typeof medicalRepresentativePayments.$inferSelect;

const lower = (id: unknown) => String(id).toLowerCase();
const hex = (id: unknown): string | null => {
  const v = typeof id === 'string' ? id.toLowerCase() : id != null ? String(id).toLowerCase() : '';
  return isHexId(v) ? v : null;
};
const hexes = (ids: unknown[]) => [...new Set(ids.map(hex).filter((v): v is string => !!v))];

function compact(values: Record<string, unknown>): Record<string, any> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

// ── Shape ────────────────────────────────────────────────────────────────────────────────

/** A row as the lean Mongo document (without `activationTokenHash`, which was select:false). */
export function repDoc(row: RepRow, tenantIds: string[] = [], payments: PaymentRow[] = []): RepDoc {
  const teamInvite = compact({ teamId: row.teamInviteTeamId, invitedBy: row.teamInviteInvitedBy, invitedAt: row.teamInviteInvitedAt });
  return compact({
    _id: row.id,
    tenantIds,
    userId: row.userId,
    firstName: row.firstName,
    lastName: row.lastName,
    email: row.email,
    phone: row.phone,
    phoneVerifiedAt: row.phoneVerifiedAt,
    activationTokenExpiresAt: row.activationTokenExpiresAt,
    activationCheckoutId: row.activationCheckoutId,
    company: row.company,
    territory: row.territory,
    products: row.products ?? [],
    availability: row.availability ?? [],
    availabilityOverrides: row.availabilityOverrides ?? [],
    internalNotes: row.internalNotes ?? [],
    performanceMetrics: compact({
      totalVisits: row.performanceTotalVisits ?? 0,
      completedVisits: row.performanceCompletedVisits ?? 0,
      cancelledVisits: row.performanceCancelledVisits ?? 0,
      lastUpdated: row.performanceLastUpdated,
    }),
    title: row.title,
    bio: row.bio,
    status: row.status,
    inviteDeferred: row.inviteDeferred,
    isActivated: row.isActivated,
    activationDate: row.activationDate,
    paymentStatus: row.paymentStatus,
    paymentDate: row.paymentDate,
    paymentAmount: row.paymentAmount,
    paymentMethod: row.paymentMethod,
    paymentReference: row.paymentReference,
    subscription: compact({
      billingCycle: row.subscriptionBillingCycle ?? 'monthly',
      plan: row.subscriptionPlan,
      expiresAt: row.subscriptionExpiresAt,
      lastPaymentId: row.subscriptionLastPaymentId,
      paymentHistory: payments.map((p) =>
        compact({ paymentId: p.paymentId, amount: p.amount, billingCycle: p.billingCycle, plan: p.plan, paidAt: p.paidAt })
      ),
    }),
    teamId: row.teamId,
    teamInvite: Object.keys(teamInvite).length ? teamInvite : undefined,
    lastLogin: row.lastLogin,
    profileImage: row.profileImage,
    notificationsEnabled: row.notificationsEnabled ?? true,
    emailNotifications: row.emailNotifications ?? true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }) as RepDoc;
}

/** Each rep's clinics (rep_tenants), by rep id. */
export async function repTenantIds(repIds: string[], db: DbOrTx = getDb()): Promise<Map<string, string[]>> {
  const ids = hexes(repIds);
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  const rows = await db.select().from(repTenants).where(inArray(repTenants.repId, ids)).orderBy(asc(repTenants.tenantId));
  for (const r of rows) out.get(r.repId)?.push(r.tenantId);
  return out;
}

async function paymentsOf(repId: string, db: DbOrTx): Promise<PaymentRow[]> {
  return db
    .select()
    .from(medicalRepresentativePayments)
    .where(eq(medicalRepresentativePayments.repId, repId))
    .orderBy(asc(medicalRepresentativePayments.position));
}

/** Rows to lean docs (clinics loaded; payment history only with `payments`). */
export async function repDocs(rows: RepRow[], opts: { payments?: boolean } = {}, db: DbOrTx = getDb()): Promise<RepDoc[]> {
  const tenantsOf = await repTenantIds(rows.map((r) => r.id), db);
  const pays = opts.payments ? await Promise.all(rows.map((r) => paymentsOf(r.id, db))) : [];
  return rows.map((r, i) => repDoc(r, tenantsOf.get(r.id) ?? [], pays[i] ?? []));
}

/** `userId` replaced by `{ _id, name, email, status }` (populate('userId', 'name email status')); null when gone. */
export async function populateRepUsers(docs: RepDoc[], db: DbOrTx = getDb()): Promise<RepDoc[]> {
  const ids = hexes(docs.map((d) => d.userId));
  const rows = ids.length
    ? await db.select({ _id: users.id, name: users.name, email: users.email, status: users.status }).from(users).where(inArray(users.id, ids))
    : [];
  const byId = new Map(rows.map((u) => [u._id, u]));
  for (const d of docs) if (d.userId) d.userId = byId.get(String(d.userId)) ?? null;
  return docs;
}

// ── Reading one rep ──────────────────────────────────────────────────────────────────────

export async function getRepRow(id: unknown, db: DbOrTx = getDb()): Promise<RepRow | null> {
  const rid = hex(id);
  if (!rid) return null;
  const [row] = await db.select().from(medicalRepresentatives).where(eq(medicalRepresentatives.id, rid)).limit(1);
  return row ?? null;
}

/** The lean document of one rep (with its payment history), any clinic. */
export async function getRepDoc(id: unknown, db: DbOrTx = getDb()): Promise<RepDoc | null> {
  const row = await getRepRow(id, db);
  return row ? (await repDocs([row], { payments: true }, db))[0] : null;
}

/** The session's own profile row (`{ userId, tenantIds: tenantId }`). */
export async function getOwnRepRow(owner: RepOwner, db: DbOrTx = getDb()): Promise<RepRow | null> {
  const [row] = await db.select().from(medicalRepresentatives).where(repProfileWhere(owner)).limit(1);
  return row ?? null;
}

/** The session's own profile as a lean document (with payment history; callers strip private fields). */
export async function getOwnRepDoc(owner: RepOwner, db: DbOrTx = getDb()): Promise<RepDoc | null> {
  const row = await getOwnRepRow(owner, db);
  return row ? (await repDocs([row], { payments: true }, db))[0] : null;
}

/** Whether the rep with this login switched push off (null: no profile). */
export async function repPushEnabledForUser(userId: unknown, db: DbOrTx = getDb()): Promise<boolean | null> {
  const uid = hex(userId);
  if (!uid) return null;
  const [row] = await db
    .select({ on: medicalRepresentatives.notificationsEnabled })
    .from(medicalRepresentatives)
    .where(eq(medicalRepresentatives.userId, uid))
    .limit(1);
  return row ? row.on !== false : null;
}

/** Whether any rep with this login switched push off (`exists({ userId, notificationsEnabled: false })`). */
export async function repMutedForUser(userId: unknown, db: DbOrTx = getDb()): Promise<boolean> {
  const uid = hex(userId);
  if (!uid) return false;
  const [row] = await db
    .select({ id: medicalRepresentatives.id })
    .from(medicalRepresentatives)
    .where(and(eq(medicalRepresentatives.userId, uid), eq(medicalRepresentatives.notificationsEnabled, false)))
    .limit(1);
  return !!row;
}

/** Who to tell about a rep: their login and push switch. */
export async function repNotifyTarget(repId: unknown, db: DbOrTx = getDb()): Promise<{ userId: string | null; notificationsEnabled: boolean } | null> {
  const rid = hex(repId);
  if (!rid) return null;
  const [row] = await db
    .select({ userId: medicalRepresentatives.userId, on: medicalRepresentatives.notificationsEnabled })
    .from(medicalRepresentatives)
    .where(eq(medicalRepresentatives.id, rid))
    .limit(1);
  return row ? { userId: row.userId, notificationsEnabled: row.on !== false } : null;
}

// ── A clinic's representatives ───────────────────────────────────────────────────────────

const linkedTo = (tenantId: string) =>
  sql`exists (select 1 from ${repTenants} rt where rt.rep_id = ${sql.raw('"medical_representatives"."id"')} and rt.tenant_id = ${tenantId})`;

export type ClinicRepQuery = { status?: string; company?: string; search?: string; skip: number; limit: number };

/** The clinic's reps, newest first, with `userId` populated. */
export async function listClinicReps(tenantId: string, q: ClinicRepQuery, db: DbOrTx = getDb()): Promise<{ docs: RepDoc[]; total: number }> {
  const tid = hex(tenantId);
  if (!tid) return { docs: [], total: 0 };
  const where = and(
    linkedTo(tid),
    q.status ? eq(medicalRepresentatives.status, q.status as RepRow['status']) : undefined,
    q.company ? ilike(medicalRepresentatives.company, likeText(q.company)) : undefined,
    q.search
      ? or(
          ilike(medicalRepresentatives.firstName, likeText(q.search)),
          ilike(medicalRepresentatives.lastName, likeText(q.search)),
          ilike(medicalRepresentatives.email, likeText(q.search)),
          ilike(medicalRepresentatives.company, likeText(q.search))
        )
      : undefined
  );
  const [rows, [{ n }]] = await Promise.all([
    db
      .select(repColumnsWithoutPhoto)
      .from(medicalRepresentatives)
      .where(where)
      .orderBy(desc(medicalRepresentatives.createdAt), desc(medicalRepresentatives.id))
      .offset(q.skip)
      .limit(q.limit),
    db.select({ n: count() }).from(medicalRepresentatives).where(where),
  ]);
  return { docs: await populateRepUsers(await repDocs(rows, {}, db), db), total: Number(n) };
}

/** One of the clinic's reps (userId populated), or null. */
export async function getClinicRep(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<RepDoc | null> {
  const tid = hex(tenantId);
  const rid = hex(id);
  if (!tid || !rid) return null;
  const [row] = await db
    .select()
    .from(medicalRepresentatives)
    .where(and(eq(medicalRepresentatives.id, rid), linkedTo(tid)))
    .limit(1);
  if (!row) return null;
  return (await populateRepUsers(await repDocs([row], {}, db), db))[0];
}

/** The rep (if any) paying for this clinic's plan. */
export async function sponsoringRepId(tenantId: string, db: DbOrTx = getDb()): Promise<string | null> {
  const tid = hex(tenantId);
  if (!tid) return null;
  const [row] = await db
    .select({ repId: clinicSponsorships.repId })
    .from(clinicSponsorships)
    .where(and(eq(clinicSponsorships.tenantId, tid), eq(clinicSponsorships.status, 'accepted')))
    .limit(1);
  return row?.repId ?? null;
}

/** The rep with this email (one account per email), with its clinics. */
export async function findRepByEmail(email: string, db: DbOrTx = getDb()): Promise<{ id: string; tenantIds: string[] } | null> {
  const [row] = await db
    .select({ id: medicalRepresentatives.id })
    .from(medicalRepresentatives)
    .where(eq(medicalRepresentatives.email, email.toLowerCase().trim()))
    .limit(1);
  if (!row) return null;
  return { id: row.id, tenantIds: (await repTenantIds([row.id], db)).get(row.id) ?? [] };
}

/** `$addToSet: { tenantIds }`. */
export async function linkRepToClinic(repId: unknown, tenantId: unknown, db: DbOrTx = getDb()): Promise<void> {
  const rid = hex(repId);
  const tid = hex(tenantId);
  if (!rid || !tid) return;
  await db.insert(repTenants).values({ repId: rid, tenantId: tid }).onConflictDoNothing();
}

/** `$pull: { tenantIds }`; false when the rep wasn't the clinic's. */
export async function unlinkRepFromClinic(repId: unknown, tenantId: unknown, db: DbOrTx = getDb()): Promise<boolean> {
  const rid = hex(repId);
  const tid = hex(tenantId);
  if (!rid || !tid) return false;
  const gone = await db
    .delete(repTenants)
    .where(and(eq(repTenants.repId, rid), eq(repTenants.tenantId, tid)))
    .returning({ repId: repTenants.repId });
  return gone.length > 0;
}

/** Whether a login account (any clinic, or none) uses this email, other than `exceptUserId`. */
export async function userEmailTaken(email: string, exceptUserId?: unknown, db: DbOrTx = getDb()): Promise<boolean> {
  const except = hex(exceptUserId);
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.email, email.toLowerCase().trim()), except ? ne(users.id, except) : undefined))
    .limit(1);
  return !!row;
}

/** Whether a rep profile uses this email, other than `exceptRepId`. */
export async function repEmailTaken(email: string, exceptRepId?: unknown, db: DbOrTx = getDb()): Promise<boolean> {
  const except = hex(exceptRepId);
  const [row] = await db
    .select({ id: medicalRepresentatives.id })
    .from(medicalRepresentatives)
    .where(and(eq(medicalRepresentatives.email, email.toLowerCase().trim()), except ? ne(medicalRepresentatives.id, except) : undefined))
    .limit(1);
  return !!row;
}

/** Set a rep's login account status. */
export async function setRepUserStatus(userId: unknown, status: 'active' | 'inactive', db: DbOrTx = getDb()): Promise<void> {
  const uid = hex(userId);
  if (!uid) return;
  await db.update(users).set({ status }).where(eq(users.id, uid));
}

// ── Creating and changing a rep ──────────────────────────────────────────────────────────

export type NewRep = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  company: string;
  territory?: string;
  title?: string;
  products?: string[];
  phoneVerifiedAt?: Date | null;
  status?: RepRow['status'];
  isActivated?: boolean;
  paymentStatus?: RepRow['paymentStatus'];
  inviteDeferred?: boolean;
  tenantIds?: string[];
};

const trimmed = (v: string | undefined | null) => (typeof v === 'string' ? v.trim() : v ?? undefined);

/**
 * The tenant-less `medical-representative` role (system role), created with the standard
 * access when it doesn't exist yet.
 */
async function repRoleId(db: DbOrTx): Promise<string> {
  const find = () =>
    db
      .select({ id: roles.id })
      .from(roles)
      .where(and(isNull(roles.tenantId), eq(roles.name, 'medical-representative')))
      .limit(1);
  const [found] = await find();
  if (found) return found.id;
  const standard = STANDARD_ROLE['medical-representative'];
  await db
    .insert(roles)
    .values({
      tenantId: null,
      name: 'medical-representative',
      displayName: standard.displayName,
      description: standard.description,
      level: standard.level,
      isActive: true,
      defaultPermissions: DEFAULT_ROLE_PERMISSIONS['medical-representative'] ?? [],
    })
    .onConflictDoNothing();
  const [made] = await find();
  return made.id;
}

export type CreatedRep = { row: RepRow; userId: string | null };

/**
 * Insert a rep and its clinics, then its login account (the old post-save hook): an existing
 * tenant-less account with this email is linked; otherwise a new one with the
 * `medical-representative` role and either `presetPasswordHash` (app sign-up: no invite) or a
 * set-password invite, emailed after commit unless `inviteDeferred`. The account step runs in a
 * savepoint and never blocks the rep, as the hook didn't.
 */
export async function createRep(values: NewRep, opts: { presetPasswordHash?: string } = {}, db: DbOrTx = getDb()): Promise<CreatedRep> {
  let invite: { email: string; name: string; token: string } | null = null;
  const result = await db.transaction(async (tx) => {
    const id = newId();
    const email = values.email.toLowerCase().trim();
    const [row] = await tx
      .insert(medicalRepresentatives)
      .values({
        id,
        firstName: values.firstName.trim(),
        lastName: values.lastName.trim(),
        email,
        phone: (values.phone ?? '').trim(),
        phoneVerifiedAt: values.phoneVerifiedAt ?? null,
        company: (values.company ?? '').trim(),
        territory: trimmed(values.territory),
        title: trimmed(values.title),
        products: (values.products ?? []).map((p) => p.trim()),
        status: values.status ?? 'inactive',
        isActivated: values.isActivated ?? false,
        paymentStatus: values.paymentStatus ?? 'pending',
        inviteDeferred: values.inviteDeferred ?? null,
      })
      .returning();
    const tids = hexes(values.tenantIds ?? []);
    if (tids.length) await tx.insert(repTenants).values(tids.map((tenantId) => ({ repId: id, tenantId }))).onConflictDoNothing();

    let userId: string | null = null;
    try {
      userId = await tx.transaction(async (sp) => {
        const [existing] = await sp
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.email, email), isNull(users.tenantId)))
          .limit(1);
        if (existing) return existing.id;
        const roleId = await repRoleId(sp);
        const name = `${row.firstName} ${row.lastName}`.trim();
        let credentials: Partial<typeof users.$inferInsert>;
        if (opts.presetPasswordHash) {
          credentials = { password: opts.presetPasswordHash, mustSetPassword: false };
        } else {
          const token = generateInviteToken();
          credentials = { password: await randomUnusablePasswordHash(), mustSetPassword: true, ...inviteUpdate(token) };
          if (!values.inviteDeferred) invite = { email, name, token: token.token };
        }
        const uid = newId();
        await sp.insert(users).values({
          id: uid,
          name,
          email,
          password: credentials.password!,
          ...credentials,
          roleId,
          medicalRepresentativeProfileId: id,
          tenantId: null,
          status: 'active',
        } as typeof users.$inferInsert);
        return uid;
      });
    } catch (error) {
      invite = null;
      console.error('Error creating User for MedicalRepresentative:', (error as Error)?.message);
    }
    if (userId) {
      const [linked] = await tx.update(medicalRepresentatives).set({ userId }).where(eq(medicalRepresentatives.id, id)).returning();
      return { row: linked, userId };
    }
    return { row, userId: null };
  });
  const sent = invite as { email: string; name: string; token: string } | null;
  if (sent) void sendSetPasswordEmail({ email: sent.email, name: sent.name, token: sent.token, tenantId: null, kind: 'invite' }).catch(() => undefined);
  return result;
}

/** Take back a rep the sign-up made without a login (only while it still has none). */
export async function deleteRepWithoutLogin(repId: unknown, db: DbOrTx = getDb()): Promise<void> {
  const rid = hex(repId);
  if (!rid) return;
  await db.delete(medicalRepresentatives).where(and(eq(medicalRepresentatives.id, rid), isNull(medicalRepresentatives.userId)));
}

export type RepChanges = Partial<
  Pick<
    typeof medicalRepresentatives.$inferInsert,
    | 'firstName'
    | 'lastName'
    | 'email'
    | 'phone'
    | 'phoneVerifiedAt'
    | 'company'
    | 'territory'
    | 'products'
    | 'status'
    | 'availability'
    | 'title'
    | 'bio'
    | 'profileImage'
    | 'notificationsEnabled'
    | 'emailNotifications'
    | 'paymentAmount'
    | 'activationCheckoutId'
    | 'lastLogin'
  >
>;

/**
 * Update a rep. Keys left undefined keep their value (as Mongoose dropped them from `$set`). A new
 * `phone` clears `phoneVerifiedAt` unless the same write sets it (the model's pre-save rule): an
 * unproven number can't sign in by texted code.
 */
export async function updateRep(id: unknown, changes: RepChanges, db: DbOrTx = getDb()): Promise<RepRow | null> {
  const rid = hex(id);
  if (!rid) return null;
  const set: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(changes)) if (v !== undefined) set[k] = typeof v === 'string' && k !== 'profileImage' ? v.trim() : v;
  if (typeof set.email === 'string') set.email = (set.email as string).toLowerCase();
  if (set.phone !== undefined && !('phoneVerifiedAt' in set)) {
    set.phoneVerifiedAt = sql`case when ${medicalRepresentatives.phone} is distinct from ${set.phone} then null else ${medicalRepresentatives.phoneVerifiedAt} end`;
  }
  if (!Object.keys(set).length) return getRepRow(rid, db);
  const [row] = await db.update(medicalRepresentatives).set(set).where(eq(medicalRepresentatives.id, rid)).returning();
  return row ?? null;
}

/** Last sign-in on the profile and its account. */
export async function touchRepLogin(repId: unknown, userId: unknown, now = new Date(), db: DbOrTx = getDb()): Promise<void> {
  const rid = hex(repId);
  const uid = hex(userId);
  await Promise.all([
    rid ? db.update(medicalRepresentatives).set({ lastLogin: now }).where(eq(medicalRepresentatives.id, rid)) : null,
    uid ? db.update(users).set({ lastLogin: now }).where(eq(users.id, uid)) : null,
  ]);
}

// ── Sign-in ──────────────────────────────────────────────────────────────────────────────

/** A rep's login account as the sign-in routes use it. */
export type RepUser = {
  _id: string;
  email: string;
  tenantId: string | null;
  status: 'active' | 'inactive' | 'suspended';
  totpEnabled: boolean;
  sessionVersion: number;
  mustSetPassword: boolean;
  roleId: string;
  roleName: string;
  medicalRepresentativeProfile: string | null;
};

const repUserColumns = {
  _id: users.id,
  email: users.email,
  tenantId: users.tenantId,
  status: users.status,
  totpEnabled: users.totpEnabled,
  sessionVersion: users.sessionVersion,
  mustSetPassword: users.mustSetPassword,
  roleId: roles.id,
  roleName: roles.name,
  medicalRepresentativeProfile: users.medicalRepresentativeProfileId,
};

/** The account a rep sign-in names (the clinic's when there is one), with its password hash. */
export async function findRepUserForSignIn(
  email: string,
  tenantId: string | null,
  db: DbOrTx = getDb()
): Promise<(RepUser & { password: string }) | null> {
  const tid = tenantId ? hex(tenantId) : null;
  if (tenantId && !tid) return null;
  const [row] = await db
    .select({ ...repUserColumns, password: users.password })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(users.email, email), tid ? eq(users.tenantId, tid) : undefined))
    .orderBy(sql`${users.tenantId} nulls first`, asc(users.id))
    .limit(1);
  return (row as (RepUser & { password: string }) | undefined) ?? null;
}

/** A tenant-less account by email with its password (activation checkout sign-in). */
export async function findTenantlessUserWithPassword(email: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({ _id: users.id, password: users.password, medicalRepresentativeProfile: users.medicalRepresentativeProfileId })
    .from(users)
    .where(and(eq(users.email, email), isNull(users.tenantId)))
    .limit(1);
  return row ?? null;
}

export async function getRepUser(userId: unknown, db: DbOrTx = getDb()): Promise<RepUser | null> {
  const uid = hex(userId);
  if (!uid) return null;
  const [row] = await db.select(repUserColumns).from(users).innerJoin(roles, eq(roles.id, users.roleId)).where(eq(users.id, uid)).limit(1);
  return (row as RepUser | undefined) ?? null;
}

/** The account's password hash (password change). */
export async function getRepUserPassword(userId: unknown, db: DbOrTx = getDb()): Promise<{ email: string; password: string } | null> {
  const uid = hex(userId);
  if (!uid) return null;
  const [row] = await db.select({ email: users.email, password: users.password }).from(users).where(eq(users.id, uid)).limit(1);
  return row ?? null;
}

export async function setRepUserPassword(userId: unknown, passwordHash: string, db: DbOrTx = getDb()): Promise<void> {
  const uid = hex(userId);
  if (!uid) return;
  await db.update(users).set({ password: passwordHash }).where(eq(users.id, uid));
}

/** The rep profile behind an account: its linked profile, else the rep with the account's email. */
export async function repProfileOfUser(user: Pick<RepUser, 'email' | 'medicalRepresentativeProfile'>, db: DbOrTx = getDb()): Promise<RepRow | null> {
  if (user.medicalRepresentativeProfile) return getRepRow(user.medicalRepresentativeProfile, db);
  const [row] = await db
    .select()
    .from(medicalRepresentatives)
    .where(eq(medicalRepresentatives.email, String(user.email).toLowerCase()))
    .limit(1);
  return row ?? null;
}

/** Reps whose verified own phone is one of these spellings (at most `limit`). */
export async function repsByVerifiedPhone(variants: string[], limit = 2, db: DbOrTx = getDb()): Promise<RepRow[]> {
  if (!variants.length) return [];
  return db
    .select()
    .from(medicalRepresentatives)
    .where(and(inArray(medicalRepresentatives.phone, variants), isNotNull(medicalRepresentatives.phoneVerifiedAt)))
    .limit(limit);
}

// ── Activation ───────────────────────────────────────────────────────────────────────────

export async function setActivationToken(repId: unknown, hash: string, expiresAt: Date, db: DbOrTx = getDb()): Promise<void> {
  const rid = hex(repId);
  if (!rid) return;
  await db
    .update(medicalRepresentatives)
    .set({ activationTokenHash: hash, activationTokenExpiresAt: expiresAt })
    .where(eq(medicalRepresentatives.id, rid));
}

/** The rep a live activation pass belongs to. */
export async function repByActivationTokenHash(hash: string, now = new Date(), db: DbOrTx = getDb()): Promise<RepRow | null> {
  const [row] = await db
    .select()
    .from(medicalRepresentatives)
    .where(and(eq(medicalRepresentatives.activationTokenHash, hash), gt(medicalRepresentatives.activationTokenExpiresAt, now)))
    .limit(1);
  return row ?? null;
}

/** Spend the pass (once). */
export async function spendActivationToken(repId: unknown, hash: string, db: DbOrTx = getDb()): Promise<boolean> {
  const rid = hex(repId);
  if (!rid) return false;
  const rows = await db
    .update(medicalRepresentatives)
    .set({ activationTokenHash: null, activationTokenExpiresAt: null })
    .where(and(eq(medicalRepresentatives.id, rid), eq(medicalRepresentatives.activationTokenHash, hash)))
    .returning({ id: medicalRepresentatives.id });
  return rows.length > 0;
}

/** Apply a paid activation once (payment status not yet completed). */
export async function activateRepPayment(
  repId: unknown,
  p: { reference: string; method: string; amount: number; now?: Date },
  db: DbOrTx = getDb()
): Promise<boolean> {
  const rid = hex(repId);
  if (!rid) return false;
  const now = p.now ?? new Date();
  const rows = await db
    .update(medicalRepresentatives)
    .set({
      isActivated: true,
      paymentStatus: 'completed',
      paymentDate: now,
      activationDate: now,
      paymentReference: p.reference,
      paymentMethod: p.method,
      paymentAmount: p.amount,
      status: 'active',
    })
    .where(and(eq(medicalRepresentatives.id, rid), ne(medicalRepresentatives.paymentStatus, 'completed')))
    .returning({ id: medicalRepresentatives.id });
  return rows.length > 0;
}

/**
 * Clear `inviteDeferred` once and give the rep's account a fresh invite. Returns who to email, or
 * null when the rep had no held invite (or no account).
 */
export async function claimDeferredInvite(
  repId: unknown,
  invite: { tokenHash: string; expiresAt: Date },
  db: DbOrTx = getDb()
): Promise<{ email: string; name: string } | null> {
  const rid = hex(repId);
  if (!rid) return null;
  const [rep] = await db
    .update(medicalRepresentatives)
    .set({ inviteDeferred: null })
    .where(and(eq(medicalRepresentatives.id, rid), eq(medicalRepresentatives.inviteDeferred, true)))
    .returning({ userId: medicalRepresentatives.userId, firstName: medicalRepresentatives.firstName, lastName: medicalRepresentatives.lastName, email: medicalRepresentatives.email });
  if (!rep?.userId) return null;
  await db
    .update(users)
    .set({ inviteTokenHash: invite.tokenHash, inviteExpiresAt: invite.expiresAt })
    .where(and(eq(users.id, rep.userId), eq(users.medicalRepresentativeProfileId, rid)));
  return { email: rep.email, name: `${rep.firstName} ${rep.lastName}`.trim() };
}

// ── Subscriptions and team billing ───────────────────────────────────────────────────────

export type RepSubscriptionState = { expiresAt: Date | null; plan: 'standard' | 'pro' | null; paid: boolean };

/** A rep's subscription, and whether `paymentId` was already applied. */
export async function repSubscriptionState(repId: unknown, paymentId: string, db: DbOrTx = getDb()): Promise<RepSubscriptionState | null> {
  const rid = hex(repId);
  if (!rid) return null;
  const [row] = await db
    .select({
      expiresAt: medicalRepresentatives.subscriptionExpiresAt,
      plan: medicalRepresentatives.subscriptionPlan,
      paid: sql<boolean>`exists (select 1 from ${medicalRepresentativePayments} p where p.rep_id = ${rid} and p.payment_id = ${paymentId})`,
    })
    .from(medicalRepresentatives)
    .where(eq(medicalRepresentatives.id, rid))
    .limit(1);
  return row ?? null;
}

/** Record a rep payment once and set the subscription; false when it was already applied. */
export async function applyRepPaymentRow(
  repId: string,
  p: { paymentId: string; amount: number; billingCycle: 'monthly' | 'yearly'; plan: 'standard' | 'pro'; expiresAt: Date; paidAt: Date },
  db: DbOrTx = getDb()
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(medicalRepresentativePayments)
      .values({
        repId,
        position: sql`(select coalesce(max(position) + 1, 0) from ${medicalRepresentativePayments} where rep_id = ${repId})`,
        paymentId: p.paymentId,
        amount: p.amount,
        billingCycle: p.billingCycle,
        plan: p.plan,
        paidAt: p.paidAt,
      })
      .onConflictDoNothing()
      .returning({ id: medicalRepresentativePayments.id });
    if (!inserted.length) return false;
    await tx
      .update(medicalRepresentatives)
      .set({
        subscriptionBillingCycle: p.billingCycle,
        subscriptionPlan: p.plan,
        subscriptionExpiresAt: p.expiresAt,
        subscriptionLastPaymentId: p.paymentId,
      })
      .where(eq(medicalRepresentatives.id, repId));
    return true;
  });
}

export type TeamRow = typeof repTeams.$inferSelect;

/** A team's seats and end, plus its member count. */
export async function teamSeats(teamId: unknown, db: DbOrTx = getDb()): Promise<{ seats: number; expiresAt: Date | null; members: number }> {
  const tid = hex(teamId);
  if (!tid) return { seats: 0, expiresAt: null, members: 0 };
  const [[team], [{ n }]] = await Promise.all([
    db.select({ seats: repTeams.subscriptionSeats, expiresAt: repTeams.subscriptionExpiresAt }).from(repTeams).where(eq(repTeams.id, tid)).limit(1),
    db.select({ n: count() }).from(medicalRepresentatives).where(eq(medicalRepresentatives.teamId, tid)),
  ]);
  return { seats: team?.seats ?? 0, expiresAt: team?.expiresAt ?? null, members: Number(n) };
}

/** A team's subscription end and whether `paymentId` was already applied. */
export async function teamSubscriptionState(teamId: unknown, paymentId: string, db: DbOrTx = getDb()) {
  const tid = hex(teamId);
  if (!tid) return null;
  const [row] = await db
    .select({
      expiresAt: repTeams.subscriptionExpiresAt,
      paid: sql<boolean>`exists (select 1 from ${repTeamPayments} p where p.team_id = ${tid} and p.payment_id = ${paymentId})`,
    })
    .from(repTeams)
    .where(eq(repTeams.id, tid))
    .limit(1);
  return row ?? null;
}

/** Record a team payment once and set its seats and end; false when it was already applied. */
export async function applyTeamPaymentRow(
  teamId: string,
  p: { paymentId: string; amount: number; seats: number; billingCycle: 'monthly' | 'yearly'; expiresAt: Date; paidAt: Date },
  db: DbOrTx = getDb()
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(repTeamPayments)
      .values({
        teamId,
        position: sql`(select coalesce(max(position) + 1, 0) from ${repTeamPayments} where team_id = ${teamId})`,
        paymentId: p.paymentId,
        amount: p.amount,
        seats: p.seats,
        billingCycle: p.billingCycle,
        paidAt: p.paidAt,
      })
      .onConflictDoNothing()
      .returning({ id: repTeamPayments.id });
    if (!inserted.length) return false;
    await tx
      .update(repTeams)
      .set({ subscriptionSeats: p.seats, subscriptionBillingCycle: p.billingCycle, subscriptionExpiresAt: p.expiresAt, subscriptionLastPaymentId: p.paymentId })
      .where(eq(repTeams.id, teamId));
    return true;
  });
}

// ── Teams ────────────────────────────────────────────────────────────────────────────────

export type TeamMe = {
  _id: string;
  userId: string;
  firstName: string;
  lastName: string;
  email: string;
  company?: string;
  teamId?: string;
  teamInvite?: { teamId?: string; invitedBy?: string; invitedAt?: Date };
};

function teamMeOf(row: RepRow): TeamMe {
  const invite = compact({ teamId: row.teamInviteTeamId, invitedBy: row.teamInviteInvitedBy, invitedAt: row.teamInviteInvitedAt });
  return compact({
    _id: row.id,
    userId: row.userId,
    firstName: row.firstName,
    lastName: row.lastName,
    email: row.email,
    company: row.company,
    teamId: row.teamId,
    teamInvite: Object.keys(invite).length ? invite : undefined,
  }) as TeamMe;
}

export async function loadTeamMe(owner: RepOwner, db: DbOrTx = getDb()): Promise<TeamMe | null> {
  const row = await getOwnRepRow(owner, db);
  return row ? teamMeOf(row) : null;
}

export type TeamDoc = {
  _id: string;
  name: string;
  managerUserIds: string[];
  subscription: { seats: number; billingCycle: string; expiresAt?: Date; lastPaymentId?: string };
};

export async function getTeam(teamId: unknown, db: DbOrTx = getDb()): Promise<TeamDoc | null> {
  const tid = hex(teamId);
  if (!tid) return null;
  const [row] = await db.select().from(repTeams).where(eq(repTeams.id, tid)).limit(1);
  if (!row) return null;
  const managers = await db
    .select({ userId: repTeamManagers.userId })
    .from(repTeamManagers)
    .where(eq(repTeamManagers.teamId, tid))
    .orderBy(asc(repTeamManagers.position));
  return {
    _id: row.id,
    name: row.name,
    managerUserIds: managers.map((m) => m.userId),
    subscription: compact({
      seats: row.subscriptionSeats ?? 0,
      billingCycle: row.subscriptionBillingCycle ?? 'monthly',
      expiresAt: row.subscriptionExpiresAt,
      lastPaymentId: row.subscriptionLastPaymentId,
    }) as TeamDoc['subscription'],
  };
}

export async function teamName(teamId: unknown, db: DbOrTx = getDb()): Promise<string | null> {
  const tid = hex(teamId);
  if (!tid) return null;
  const [row] = await db.select({ name: repTeams.name }).from(repTeams).where(eq(repTeams.id, tid)).limit(1);
  return row?.name ?? null;
}

export type TeamMember = { _id: string; userId: string | null; firstName: string; lastName: string; email: string; company: string; territory?: string };

/** The team's members, by last then first name. */
export async function teamMembers(teamId: unknown, db: DbOrTx = getDb()): Promise<TeamMember[]> {
  const tid = hex(teamId);
  if (!tid) return [];
  const rows = await db
    .select({
      _id: medicalRepresentatives.id,
      userId: medicalRepresentatives.userId,
      firstName: medicalRepresentatives.firstName,
      lastName: medicalRepresentatives.lastName,
      email: medicalRepresentatives.email,
      company: medicalRepresentatives.company,
      territory: medicalRepresentatives.territory,
    })
    .from(medicalRepresentatives)
    .where(eq(medicalRepresentatives.teamId, tid))
    .orderBy(asc(medicalRepresentatives.lastName), asc(medicalRepresentatives.firstName), asc(medicalRepresentatives.id));
  return rows.map((r) => compact(r) as TeamMember);
}

export async function countTeamMembers(teamId: unknown, exceptRepId?: unknown, db: DbOrTx = getDb()): Promise<number> {
  const tid = hex(teamId);
  if (!tid) return 0;
  const except = hex(exceptRepId);
  const [{ n }] = await db
    .select({ n: count() })
    .from(medicalRepresentatives)
    .where(and(eq(medicalRepresentatives.teamId, tid), except ? ne(medicalRepresentatives.id, except) : undefined));
  return Number(n);
}

/** Reps with a pending invite to the team. */
export async function teamInvitees(teamId: unknown, db: DbOrTx = getDb()) {
  const tid = hex(teamId);
  if (!tid) return [];
  return db
    .select({
      _id: medicalRepresentatives.id,
      firstName: medicalRepresentatives.firstName,
      lastName: medicalRepresentatives.lastName,
      email: medicalRepresentatives.email,
      invitedAt: medicalRepresentatives.teamInviteInvitedAt,
    })
    .from(medicalRepresentatives)
    .where(eq(medicalRepresentatives.teamInviteTeamId, tid))
    .orderBy(asc(medicalRepresentatives.id));
}

const NO_INVITE = { teamInviteTeamId: null, teamInviteInvitedBy: null, teamInviteInvitedAt: null } as const;

/**
 * Start a team with this rep as its manager, while the rep is on none. Null when they joined one
 * in the meantime (nothing is left behind).
 */
class AlreadyOnTeam extends Error {}

export async function createTeamFor(repId: string, userId: string, name: string, db: DbOrTx = getDb()): Promise<TeamDoc | null> {
  try {
    const teamId = await db.transaction(async (tx) => {
      const [team] = await tx.insert(repTeams).values({ name: name.trim() }).returning({ id: repTeams.id });
      await tx.insert(repTeamManagers).values({ teamId: team.id, userId: lower(userId), position: 0 });
      const res = await tx
        .update(medicalRepresentatives)
        .set({ teamId: team.id, ...NO_INVITE })
        .where(and(eq(medicalRepresentatives.id, lower(repId)), isNull(medicalRepresentatives.teamId)))
        .returning({ id: medicalRepresentatives.id });
      if (!res.length) throw new AlreadyOnTeam();
      return team.id;
    });
    return getTeam(teamId, db);
  } catch (e) {
    if (e instanceof AlreadyOnTeam) return null;
    throw e;
  }
}

export async function renameTeam(teamId: string, name: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(repTeams).set({ name: name.trim() }).where(eq(repTeams.id, lower(teamId)));
}

/** Close a team: delete it and its pending invites. */
export async function deleteTeam(teamId: string, db: DbOrTx = getDb()): Promise<void> {
  const tid = lower(teamId);
  await db.transaction(async (tx) => {
    await tx.update(medicalRepresentatives).set(NO_INVITE).where(eq(medicalRepresentatives.teamInviteTeamId, tid));
    await tx.update(medicalRepresentatives).set({ teamId: null }).where(eq(medicalRepresentatives.teamId, tid));
    await tx.delete(repTeams).where(eq(repTeams.id, tid));
  });
}

export async function removeTeamManager(teamId: string, userId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.delete(repTeamManagers).where(and(eq(repTeamManagers.teamId, lower(teamId)), eq(repTeamManagers.userId, lower(userId))));
}

/** Take the rep off its team (`$unset: { teamId }`), only when it is on `teamId` if given. */
export async function clearRepTeam(repId: unknown, teamId?: unknown, db: DbOrTx = getDb()): Promise<boolean> {
  const rid = hex(repId);
  if (!rid) return false;
  const tid = teamId !== undefined ? hex(teamId) : null;
  const rows = await db
    .update(medicalRepresentatives)
    .set({ teamId: null })
    .where(and(eq(medicalRepresentatives.id, rid), tid ? eq(medicalRepresentatives.teamId, tid) : undefined))
    .returning({ id: medicalRepresentatives.id });
  return rows.length > 0;
}

/** Drop the rep's pending invite (to `teamId` when given). */
export async function clearTeamInvite(repId: unknown, teamId?: unknown, db: DbOrTx = getDb()): Promise<boolean> {
  const rid = hex(repId);
  if (!rid) return false;
  const tid = teamId !== undefined ? hex(teamId) : null;
  if (teamId !== undefined && !tid) return false;
  const rows = await db
    .update(medicalRepresentatives)
    .set(NO_INVITE)
    .where(and(eq(medicalRepresentatives.id, rid), tid ? eq(medicalRepresentatives.teamInviteTeamId, tid) : undefined))
    .returning({ id: medicalRepresentatives.id });
  return rows.length > 0;
}

/** Accept: join the invited team while still invited and on no team. */
export async function joinInvitedTeam(repId: string, teamId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(medicalRepresentatives)
    .set({ teamId: lower(teamId), ...NO_INVITE })
    .where(
      and(
        eq(medicalRepresentatives.id, lower(repId)),
        eq(medicalRepresentatives.teamInviteTeamId, lower(teamId)),
        isNull(medicalRepresentatives.teamId)
      )
    )
    .returning({ id: medicalRepresentatives.id });
  return rows.length > 0;
}

/**
 * Invite the activated, active rep with this email who is on no team and has no pending invite.
 * Returns who to tell, or null (no such rep: the caller answers the same either way).
 */
export async function inviteRepToTeam(
  email: string,
  teamId: string,
  invitedBy: string,
  now = new Date(),
  db: DbOrTx = getDb()
): Promise<{ userId: string | null; notificationsEnabled: boolean } | null> {
  const [row] = await db
    .update(medicalRepresentatives)
    .set({ teamInviteTeamId: lower(teamId), teamInviteInvitedBy: lower(invitedBy), teamInviteInvitedAt: now })
    .where(
      and(
        eq(medicalRepresentatives.email, email.toLowerCase().trim()),
        eq(medicalRepresentatives.isActivated, true),
        eq(medicalRepresentatives.status, 'active'),
        isNull(medicalRepresentatives.teamId),
        isNull(medicalRepresentatives.teamInviteTeamId)
      )
    )
    .returning({ userId: medicalRepresentatives.userId, on: medicalRepresentatives.notificationsEnabled });
  return row ? { userId: row.userId, notificationsEnabled: row.on !== false } : null;
}

/** A member of the team (its login), or null. */
export async function teamMember(teamId: string, repId: string, db: DbOrTx = getDb()): Promise<{ userId: string | null } | null> {
  const rid = hex(repId);
  if (!rid) return null;
  const [row] = await db
    .select({ userId: medicalRepresentatives.userId })
    .from(medicalRepresentatives)
    .where(and(eq(medicalRepresentatives.id, rid), eq(medicalRepresentatives.teamId, lower(teamId))))
    .limit(1);
  return row ?? null;
}

/** Names of accounts by id. */
export async function userName(userId: unknown, db: DbOrTx = getDb()): Promise<string | null> {
  const uid = hex(userId);
  if (!uid) return null;
  const [row] = await db.select({ name: users.name }).from(users).where(eq(users.id, uid)).limit(1);
  return row?.name ?? null;
}

const visitCols = medicalRepresentativeVisits;

/** A rep visit as the lean document without `notes`, `reminderSentAt`, `tenantId` and `aiBrief`. */
async function teamVisitDocs(rows: (typeof medicalRepresentativeVisits.$inferSelect)[], db: DbOrTx): Promise<Record<string, any>[]> {
  const ids = rows.map((r) => r.id);
  const prods = ids.length
    ? await db
        .select({ visitId: medicalRepresentativeVisitProducts.visitId, productId: medicalRepresentativeVisitProducts.productId })
        .from(medicalRepresentativeVisitProducts)
        .where(inArray(medicalRepresentativeVisitProducts.visitId, ids))
        .orderBy(asc(medicalRepresentativeVisitProducts.position))
    : [];
  const byVisit = new Map<string, string[]>();
  for (const p of prods) byVisit.set(p.visitId, [...(byVisit.get(p.visitId) ?? []), p.productId]);
  return rows.map((r) => {
    const { id, notes: _n, reminderSentAt: _r, tenantId: _t, aiBrief: _a, ...rest } = r;
    const doc = compact({ _id: id, ...rest });
    const productIds = byVisit.get(id);
    if (productIds) doc.productIds = productIds;
    return doc;
  });
}

/** The visits of these logins, newest first (team manager's view). */
export async function teamVisitsPage(
  userIds: string[],
  q: { status?: string; from?: Date; to?: Date; skip: number; limit: number },
  db: DbOrTx = getDb()
): Promise<{ visits: Record<string, any>[]; total: number }> {
  const uids = hexes(userIds);
  if (!uids.length) return { visits: [], total: 0 };
  const where = and(
    inArray(visitCols.userId, uids),
    q.status ? eq(visitCols.status, q.status as (typeof visitCols.$inferSelect)['status']) : undefined,
    q.from ? gte(visitCols.date, q.from) : undefined,
    q.to ? lte(visitCols.date, q.to) : undefined
  );
  const [rows, [{ n }]] = await Promise.all([
    db.select().from(visitCols).where(where).orderBy(desc(visitCols.date), desc(visitCols.time), desc(visitCols.id)).offset(q.skip).limit(q.limit),
    db.select({ n: count() }).from(visitCols).where(where),
  ]);
  return { visits: await teamVisitDocs(rows, db), total: Number(n) };
}

// ── AI usage ─────────────────────────────────────────────────────────────────────────────

export async function aiActionsUsed(userId: unknown, month: string, db: DbOrTx = getDb()): Promise<number> {
  const uid = hex(userId);
  if (!uid) return 0;
  const [row] = await db
    .select({ actions: repAiUsages.actions })
    .from(repAiUsages)
    .where(and(eq(repAiUsages.userId, uid), eq(repAiUsages.month, month)))
    .limit(1);
  return row?.actions ?? 0;
}

/** Take one action from the month (false when at `limit`): upsert, only incrementing under the limit. */
export async function reserveAiActionRow(userId: unknown, month: string, limit: number, feature: string, db: DbOrTx = getDb()): Promise<boolean> {
  const uid = hex(userId);
  if (!uid || limit <= 0) return false;
  const rows = await db
    .insert(repAiUsages)
    .values({ userId: uid, month, actions: 1, byFeature: { [feature]: 1 } })
    .onConflictDoUpdate({
      target: [repAiUsages.userId, repAiUsages.month],
      set: {
        actions: sql`${repAiUsages.actions} + 1`,
        byFeature: sql`jsonb_set(${repAiUsages.byFeature}, ${`{${feature}}`}::text[], to_jsonb(coalesce((${repAiUsages.byFeature} ->> ${feature})::int, 0) + 1))`,
        updatedAt: new Date(),
      },
      setWhere: lt(repAiUsages.actions, limit),
    })
    .returning({ id: repAiUsages.id });
  return rows.length > 0;
}

export async function releaseAiActionRow(userId: unknown, month: string, feature: string, db: DbOrTx = getDb()): Promise<void> {
  const uid = hex(userId);
  if (!uid) return;
  await db
    .update(repAiUsages)
    .set({
      actions: sql`${repAiUsages.actions} - 1`,
      byFeature: sql`jsonb_set(${repAiUsages.byFeature}, ${`{${feature}}`}::text[], to_jsonb(coalesce((${repAiUsages.byFeature} ->> ${feature})::int, 0) - 1))`,
    })
    .where(and(eq(repAiUsages.userId, uid), eq(repAiUsages.month, month), gt(repAiUsages.actions, 0)));
}

export async function addAiTokens(userId: unknown, month: string, usage: { input: number; output: number }, db: DbOrTx = getDb()): Promise<void> {
  const uid = hex(userId);
  if (!uid) return;
  await db
    .update(repAiUsages)
    .set({
      inputTokens: sql`${repAiUsages.inputTokens} + ${Math.round(usage.input)}`,
      outputTokens: sql`${repAiUsages.outputTokens} + ${Math.round(usage.output)}`,
    })
    .where(and(eq(repAiUsages.userId, uid), eq(repAiUsages.month, month)));
}

// ── App sign-ups ─────────────────────────────────────────────────────────────────────────

export type AppSignupRow = typeof repAppSignups.$inferSelect;
export type AppSignup = Omit<AppSignupRow, 'emailCodeHash'> & { _id: string };

const signupOf = (row: AppSignupRow): AppSignup => {
  const { emailCodeHash: _h, ...rest } = row;
  return { ...rest, _id: row.id };
};

/** Start (or restart) the sign-up for this email: new id, code and details; verification reset. */
export async function upsertAppSignup(
  email: string,
  v: { tokenHash: string; fields: RepAppSignupFields; phoneE164: string; emailCodeHash: string; emailCodeExpiresAt: Date; expiresAt: Date; decoy: boolean },
  db: DbOrTx = getDb()
): Promise<void> {
  const set = {
    tokenHash: v.tokenHash,
    fields: compact(v.fields as Record<string, unknown>) as RepAppSignupFields,
    phoneE164: v.phoneE164,
    emailCodeHash: v.emailCodeHash,
    emailCodeExpiresAt: v.emailCodeExpiresAt,
    emailCodeAttempts: 0,
    expiresAt: v.expiresAt,
    emailVerifiedAt: null,
    phoneVerifiedAt: null,
    decoy: v.decoy ? true : null,
  };
  await db
    .insert(repAppSignups)
    .values({ email, ...set })
    .onConflictDoUpdate({ target: repAppSignups.email, set: { ...set, updatedAt: new Date() } });
}

/** The live sign-up with this id hash (with the email code hash when asked). */
export async function findAppSignupByHash(
  tokenHash: string,
  withCodeHash = false,
  now = new Date(),
  db: DbOrTx = getDb()
): Promise<(AppSignup & { emailCodeHash?: string }) | null> {
  const [row] = await db
    .select()
    .from(repAppSignups)
    .where(and(eq(repAppSignups.tokenHash, tokenHash), gt(repAppSignups.expiresAt, now)))
    .limit(1);
  if (!row) return null;
  return withCodeHash ? { ...signupOf(row), emailCodeHash: row.emailCodeHash } : signupOf(row);
}

/** Count one email-code guess while under `max` and the code is live; its hash, or null. */
export async function countEmailCodeAttempt(id: string, max: number, now = new Date(), db: DbOrTx = getDb()): Promise<string | null> {
  const [row] = await db
    .update(repAppSignups)
    .set({ emailCodeAttempts: sql`${repAppSignups.emailCodeAttempts} + 1` })
    .where(and(eq(repAppSignups.id, id), lt(repAppSignups.emailCodeAttempts, max), gt(repAppSignups.emailCodeExpiresAt, now)))
    .returning({ hash: repAppSignups.emailCodeHash });
  return row?.hash ?? null;
}

/** Mark the email proven and spend its code; false when another request did. */
export async function markSignupEmailVerified(id: string, now = new Date(), db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(repAppSignups)
    .set({ emailVerifiedAt: now, emailCodeExpiresAt: new Date(0) })
    .where(and(eq(repAppSignups.id, id), isNull(repAppSignups.emailVerifiedAt)))
    .returning({ id: repAppSignups.id });
  return rows.length > 0;
}

export async function markSignupPhoneVerified(id: string, now = new Date(), db: DbOrTx = getDb()): Promise<void> {
  await db.update(repAppSignups).set({ phoneVerifiedAt: now }).where(eq(repAppSignups.id, id));
}

export async function resetSignupEmailCode(id: string, hash: string, expiresAt: Date, db: DbOrTx = getDb()): Promise<void> {
  await db.update(repAppSignups).set({ emailCodeHash: hash, emailCodeExpiresAt: expiresAt, emailCodeAttempts: 0 }).where(eq(repAppSignups.id, id));
}

/** Spend a live, fully verified sign-up (deleted here, once). */
export async function takeVerifiedSignup(tokenHash: string, now = new Date(), db: DbOrTx = getDb()): Promise<AppSignup | null> {
  const [row] = await db
    .delete(repAppSignups)
    .where(
      and(
        eq(repAppSignups.tokenHash, tokenHash),
        gt(repAppSignups.expiresAt, now),
        isNotNull(repAppSignups.emailVerifiedAt),
        isNotNull(repAppSignups.phoneVerifiedAt)
      )
    )
    .returning();
  return row ? signupOf(row) : null;
}

// ── Referral codes ───────────────────────────────────────────────────────────────────────

export type ReferralCodeRow = typeof repReferralCodes.$inferSelect;

export async function referralCodeByCode(code: string, db: DbOrTx = getDb()): Promise<ReferralCodeRow | null> {
  const [row] = await db.select().from(repReferralCodes).where(eq(repReferralCodes.code, code)).limit(1);
  return row ?? null;
}

/** Count one use while the code is active, unexpired and under its limit. */
export async function countReferralUse(codeId: string, now = new Date(), db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(repReferralCodes)
    .set({ uses: sql`${repReferralCodes.uses} + 1` })
    .where(
      and(
        eq(repReferralCodes.id, codeId),
        eq(repReferralCodes.status, 'active'),
        or(isNull(repReferralCodes.expiresAt), gt(repReferralCodes.expiresAt, now)),
        or(isNull(repReferralCodes.maxUses), lt(repReferralCodes.uses, repReferralCodes.maxUses))
      )
    )
    .returning({ id: repReferralCodes.id });
  return rows.length > 0;
}

/** Keep who referred the clinic, the first time only. */
export async function setTenantReferralIfNone(
  tenantId: string,
  r: { codeId: string; code: string; repId: string; at: Date },
  db: DbOrTx = getDb()
): Promise<void> {
  const tid = hex(tenantId);
  if (!tid) return;
  await db
    .update(tenants)
    .set({ referralCodeId: r.codeId, referralCode: r.code, referralRepId: r.repId, referralAt: r.at })
    .where(and(eq(tenants.id, tid), isNull(tenants.referralRepId)));
}

export async function activeRepCodeOf(repId: string, db: DbOrTx = getDb()): Promise<ReferralCodeRow | null> {
  const [row] = await db
    .select()
    .from(repReferralCodes)
    .where(and(eq(repReferralCodes.repId, lower(repId)), eq(repReferralCodes.source, 'rep'), eq(repReferralCodes.status, 'active')))
    .limit(1);
  return row ?? null;
}

export async function disableRepCodes(repId: string, now = new Date(), db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(repReferralCodes)
    .set({ status: 'disabled', disabledAt: now })
    .where(and(eq(repReferralCodes.repId, lower(repId)), eq(repReferralCodes.source, 'rep'), eq(repReferralCodes.status, 'active')));
}

export type NewReferralCode = {
  code: string;
  repId: string;
  source: 'rep' | 'platform';
  createdBy: string;
  label?: string;
  maxUses?: number;
  expiresAt?: Date;
};

/** Insert a code; null on a unique violation (code taken, or the rep already has an active personal code). */
export async function insertReferralCode(v: NewReferralCode, db: DbOrTx = getDb()): Promise<ReferralCodeRow | null> {
  try {
    const [row] = await db
      .insert(repReferralCodes)
      .values({
        code: v.code.trim().toUpperCase(),
        repId: lower(v.repId),
        source: v.source,
        createdBy: v.createdBy,
        label: v.label?.trim() || null,
        maxUses: v.maxUses ?? null,
        expiresAt: v.expiresAt ?? null,
      })
      .returning();
    return row;
  } catch (e) {
    if (pgError(e)?.code === UNIQUE_VIOLATION) return null;
    throw e;
  }
}

/** Clinics a rep referred, newest referral first (at most `limit`), and how many. */
export async function referredClinics(repId: string, limit = 50, db: DbOrTx = getDb()) {
  const rid = lower(repId);
  const [rows, [{ n }]] = await Promise.all([
    db
      .select({ name: tenants.name, displayName: tenants.displayName, at: tenants.referralAt })
      .from(tenants)
      .where(eq(tenants.referralRepId, rid))
      .orderBy(sql`${tenants.referralAt} desc nulls last`, desc(tenants.createdAt))
      .limit(limit),
    db.select({ n: count() }).from(tenants).where(eq(tenants.referralRepId, rid)),
  ]);
  return { clinics: rows, total: Number(n) };
}

/** Every code, newest first, with its rep. */
export async function listReferralCodeRows(limit = 200, db: DbOrTx = getDb()) {
  return db
    .select({
      code: repReferralCodes,
      rep: {
        firstName: medicalRepresentatives.firstName,
        lastName: medicalRepresentatives.lastName,
        email: medicalRepresentatives.email,
        company: medicalRepresentatives.company,
      },
    })
    .from(repReferralCodes)
    .leftJoin(medicalRepresentatives, eq(medicalRepresentatives.id, repReferralCodes.repId))
    .orderBy(desc(repReferralCodes.createdAt), desc(repReferralCodes.id))
    .limit(limit);
}

/** Activated, active reps (platform code form), by name. */
export async function activeRepOptions(db: DbOrTx = getDb()) {
  return db
    .select({
      id: medicalRepresentatives.id,
      firstName: medicalRepresentatives.firstName,
      lastName: medicalRepresentatives.lastName,
      email: medicalRepresentatives.email,
      company: medicalRepresentatives.company,
    })
    .from(medicalRepresentatives)
    .where(and(eq(medicalRepresentatives.isActivated, true), eq(medicalRepresentatives.status, 'active')))
    .orderBy(asc(medicalRepresentatives.lastName), asc(medicalRepresentatives.firstName), asc(medicalRepresentatives.id));
}

/** Turn a code off or on; null when it's gone or (re-enabling) the rep has a newer active personal code. */
export async function setReferralCodeStatusRow(id: string, status: 'active' | 'disabled', now = new Date(), db: DbOrTx = getDb()) {
  const cid = hex(id);
  if (!cid) return null;
  try {
    const [row] = await db
      .update(repReferralCodes)
      .set(status === 'disabled' ? { status, disabledAt: now } : { status, disabledAt: null })
      .where(eq(repReferralCodes.id, cid))
      .returning();
    return row ?? null;
  } catch (e) {
    if (pgError(e)?.code === UNIQUE_VIOLATION) return null;
    throw e;
  }
}

// ── Clinic access requests ───────────────────────────────────────────────────────────────

export type AccessRequestRow = typeof repAccessRequests.$inferSelect;
type AccessStatus = AccessRequestRow['status'];

/** Whether the rep has a request with the clinic in this status (answered since `since`, when given). */
export async function accessRequestExists(
  tenantId: string,
  repId: string,
  status: AccessStatus,
  since?: Date,
  db: DbOrTx = getDb()
): Promise<boolean> {
  const [row] = await db
    .select({ id: repAccessRequests.id })
    .from(repAccessRequests)
    .where(
      and(
        eq(repAccessRequests.tenantId, lower(tenantId)),
        eq(repAccessRequests.medicalRepresentativeId, lower(repId)),
        eq(repAccessRequests.status, status),
        since ? gte(repAccessRequests.respondedAt, since) : undefined
      )
    )
    .limit(1);
  return !!row;
}

/** A new pending request; null when one is already pending (unique pending index). */
export async function createAccessRequest(
  v: { tenantId: string; repId: string; userId: string; repName: string; repCompany?: string | null; message?: string },
  db: DbOrTx = getDb()
): Promise<AccessRequestRow | null> {
  try {
    const [row] = await db
      .insert(repAccessRequests)
      .values({
        tenantId: lower(v.tenantId),
        medicalRepresentativeId: lower(v.repId),
        userId: lower(v.userId),
        repName: v.repName,
        repCompany: v.repCompany || null,
        message: v.message ?? null,
      })
      .returning();
    return row;
  } catch (e) {
    if (pgError(e)?.code === UNIQUE_VIOLATION) return null;
    throw e;
  }
}

/** Withdraw the rep's (by login) pending request to the clinic. */
export async function cancelAccessRequest(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const tid = hex(tenantId);
  const uid = hex(userId);
  if (!tid || !uid) return false;
  const [row] = await db
    .select({ id: repAccessRequests.id })
    .from(repAccessRequests)
    .where(and(eq(repAccessRequests.tenantId, tid), eq(repAccessRequests.userId, uid), eq(repAccessRequests.status, 'pending')))
    .limit(1);
  if (!row) return false;
  const rows = await db
    .update(repAccessRequests)
    .set({ status: 'cancelled' })
    .where(and(eq(repAccessRequests.id, row.id), eq(repAccessRequests.status, 'pending')))
    .returning({ id: repAccessRequests.id });
  return rows.length > 0;
}

/** A clinic adding a rep answers that rep's pending requests with it. */
export async function approvePendingAccessRequests(tenantId: string, repId: string, userId: string, now = new Date(), db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(repAccessRequests)
    .set({ status: 'approved', respondedAt: now, respondedBy: hex(userId) })
    .where(
      and(
        eq(repAccessRequests.tenantId, lower(tenantId)),
        eq(repAccessRequests.medicalRepresentativeId, lower(repId)),
        eq(repAccessRequests.status, 'pending')
      )
    );
}

const REQUEST_REP_FIELDS = {
  _id: medicalRepresentatives.id,
  firstName: medicalRepresentatives.firstName,
  lastName: medicalRepresentatives.lastName,
  title: medicalRepresentatives.title,
  company: medicalRepresentatives.company,
  territory: medicalRepresentatives.territory,
  phone: medicalRepresentatives.phone,
  email: medicalRepresentatives.email,
};

function accessRequestDoc(row: AccessRequestRow, rep: Record<string, unknown> | null): Record<string, any> {
  const { id, userId: _u, medicalRepresentativeId, ...rest } = row;
  return compact({ _id: id, ...rest, medicalRepresentativeId: rep ? compact(rep) : rep === null && medicalRepresentativeId ? null : undefined });
}

/** The clinic's requests in a status (pending oldest first, others newest), with the rep's public profile. */
export async function listAccessRequests(
  tenantId: string,
  status: AccessStatus,
  q: { skip: number; limit: number },
  db: DbOrTx = getDb()
): Promise<{ requests: Record<string, any>[]; total: number; counts: Record<string, number> }> {
  const tid = hex(tenantId);
  if (!tid) return { requests: [], total: 0, counts: {} };
  const where = and(eq(repAccessRequests.tenantId, tid), eq(repAccessRequests.status, status));
  const order = status === 'pending' ? asc(repAccessRequests.createdAt) : desc(repAccessRequests.createdAt);
  const [rows, [{ n }], byStatus] = await Promise.all([
    db
      .select({ req: repAccessRequests, rep: REQUEST_REP_FIELDS })
      .from(repAccessRequests)
      .leftJoin(medicalRepresentatives, eq(medicalRepresentatives.id, repAccessRequests.medicalRepresentativeId))
      .where(where)
      .orderBy(order, asc(repAccessRequests.id))
      .offset(q.skip)
      .limit(q.limit),
    db.select({ n: count() }).from(repAccessRequests).where(where),
    db
      .select({ status: repAccessRequests.status, n: count() })
      .from(repAccessRequests)
      .where(eq(repAccessRequests.tenantId, tid))
      .groupBy(repAccessRequests.status),
  ]);
  return {
    requests: rows.map((r) => accessRequestDoc(r.req, r.rep?._id ? r.rep : null)),
    total: Number(n),
    counts: Object.fromEntries(byStatus.map((s) => [s.status, Number(s.n)])),
  };
}

export type AnswerResult = { ok: true; repId: string } | { ok: false; reason: 'missing' | 'closed' };

/** Answer a pending request (claimed while pending; approve links the rep to the clinic). */
export async function answerAccessRequest(
  tenantId: string,
  id: string,
  action: 'approve' | 'decline',
  userId: string,
  note?: string,
  now = new Date(),
  db: DbOrTx = getDb()
): Promise<AnswerResult> {
  const tid = hex(tenantId);
  const rid = hex(id);
  if (!tid || !rid) return { ok: false, reason: 'missing' };
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(repAccessRequests)
      .set({
        status: action === 'approve' ? 'approved' : 'declined',
        respondedAt: now,
        respondedBy: hex(userId),
        ...(note ? { clinicNote: note } : {}),
      })
      .where(and(eq(repAccessRequests.id, rid), eq(repAccessRequests.tenantId, tid), eq(repAccessRequests.status, 'pending')))
      .returning({ repId: repAccessRequests.medicalRepresentativeId });
    if (!row) {
      const [exists] = await tx
        .select({ id: repAccessRequests.id })
        .from(repAccessRequests)
        .where(and(eq(repAccessRequests.id, rid), eq(repAccessRequests.tenantId, tid)))
        .limit(1);
      return { ok: false, reason: exists ? 'closed' : 'missing' };
    }
    if (action === 'approve') await linkRepToClinic(row.repId, tid, tx);
    return { ok: true, repId: row.repId };
  });
}

// ── Removing a clinic's rep ──────────────────────────────────────────────────────────────

/**
 * Take the rep off the clinic. A rep that was never activated and has no clinic left is switched
 * off with its login (returned so its sessions can be revoked). Null when the rep wasn't the clinic's.
 */
export async function removeRepFromClinic(tenantId: string, repId: string, db: DbOrTx = getDb()): Promise<{ deactivatedUserId: string | null } | null> {
  return db.transaction(async (tx) => {
    if (!(await unlinkRepFromClinic(repId, tenantId, tx))) return null;
    const rid = lower(repId);
    const [row] = await tx
      .update(medicalRepresentatives)
      .set({ status: 'inactive' })
      .where(
        and(
          eq(medicalRepresentatives.id, rid),
          eq(medicalRepresentatives.isActivated, false),
          sql`not exists (select 1 from ${repTenants} rt where rt.rep_id = ${rid})`
        )
      )
      .returning({ userId: medicalRepresentatives.userId });
    if (row?.userId) await tx.update(users).set({ status: 'inactive' }).where(eq(users.id, row.userId));
    return { deactivatedUserId: row?.userId ?? null };
  });
}

// ── Unpaid sign-up cleanup ───────────────────────────────────────────────────────────────

/**
 * Remove abandoned public sign-ups (no clinic, never paid though a checkout was made, no team,
 * older than `before`) that nothing depends on: no visits or products. Their own login goes with
 * them. Returns how many were removed and kept.
 */
export async function removeUnpaidRepSignups(before: Date, limit: number, db: DbOrTx = getDb()): Promise<{ deleted: number; kept: number }> {
  const candidates = await db
    .select({ id: medicalRepresentatives.id, userId: medicalRepresentatives.userId })
    .from(medicalRepresentatives)
    .where(
      and(
        sql`not exists (select 1 from ${repTenants} rt where rt.rep_id = ${sql.raw('"medical_representatives"."id"')})`,
        eq(medicalRepresentatives.status, 'inactive'),
        eq(medicalRepresentatives.isActivated, false),
        eq(medicalRepresentatives.paymentStatus, 'pending'),
        gt(medicalRepresentatives.paymentAmount, 0),
        or(isNull(medicalRepresentatives.paymentReference), eq(medicalRepresentatives.paymentReference, '')),
        isNull(medicalRepresentatives.teamId),
        lt(medicalRepresentatives.createdAt, before)
      )
    )
    .limit(limit);
  if (!candidates.length) return { deleted: 0, kept: 0 };

  const ids = candidates.map((c) => c.id);
  const [visited, listed] = await Promise.all([
    db
      .selectDistinct({ id: medicalRepresentativeVisits.medicalRepresentativeId })
      .from(medicalRepresentativeVisits)
      .where(inArray(medicalRepresentativeVisits.medicalRepresentativeId, ids)),
    db.selectDistinct({ id: products.medicalRepresentativeId }).from(products).where(inArray(products.medicalRepresentativeId, ids)),
  ]);
  const inUse = new Set([...visited, ...listed].map((r) => r.id));
  const removable = candidates.filter((c) => !inUse.has(c.id));
  let deleted = 0;
  for (const rep of removable) {
    // One at a time: a rep another table still points at (a sponsorship, a referral code) stays.
    try {
      await db.transaction(async (tx) => {
        await tx.update(medicalRepresentatives).set({ userId: null }).where(eq(medicalRepresentatives.id, rep.id));
        if (rep.userId) await tx.delete(users).where(and(eq(users.id, rep.userId), eq(users.medicalRepresentativeProfileId, rep.id)));
        await tx.delete(medicalRepresentatives).where(eq(medicalRepresentatives.id, rep.id));
      });
      deleted++;
    } catch (error) {
      console.error('[medrep-cleanup] could not remove rep', rep.id, (error as Error)?.message);
    }
  }
  return { deleted, kept: candidates.length - deleted };
}

// ── Platform console ─────────────────────────────────────────────────────────────────────

export type PlatformRepState = 'active' | 'awaiting' | 'inactive' | 'on-leave';

export function repStateWhere(state: PlatformRepState): SQL {
  if (state === 'awaiting') return sql`${medicalRepresentatives.isActivated} is not true`;
  return and(eq(medicalRepresentatives.isActivated, true), eq(medicalRepresentatives.status, state))!;
}

export function repSearchWhere(q: string | undefined): SQL | undefined {
  const term = q?.trim();
  if (!term) return undefined;
  const like = likeText(term);
  return or(
    ilike(medicalRepresentatives.firstName, like),
    ilike(medicalRepresentatives.lastName, like),
    ilike(medicalRepresentatives.email, like),
    ilike(medicalRepresentatives.company, like),
    ilike(medicalRepresentatives.territory, like),
    ilike(medicalRepresentatives.phone, like)
  );
}

const PLATFORM_SORT = {
  newest: [desc(medicalRepresentatives.createdAt), desc(medicalRepresentatives.id)],
  oldest: [asc(medicalRepresentatives.createdAt), asc(medicalRepresentatives.id)],
  name: [asc(medicalRepresentatives.firstName), asc(medicalRepresentatives.lastName), asc(medicalRepresentatives.id)],
} as const;

/** The page of reps, counts by state, signups by month and the per-rep figures the list shows. */
export async function platformRepPage(
  opts: { q?: string; state?: PlatformRepState | ''; page: number; pageSize: number; sort: keyof typeof PLATFORM_SORT; since: Date },
  states: PlatformRepState[],
  db: DbOrTx = getDb()
) {
  const search = repSearchWhere(opts.q);
  const where = and(search, opts.state ? repStateWhere(opts.state) : undefined);
  const [[{ total }], counts, rows, signups] = await Promise.all([
    db.select({ total: count() }).from(medicalRepresentatives).where(where),
    Promise.all(
      states.map(async (s) => Number((await db.select({ n: count() }).from(medicalRepresentatives).where(and(search, repStateWhere(s))))[0].n))
    ),
    db
      .select(repColumnsWithoutPhoto)
      .from(medicalRepresentatives)
      .where(where)
      .orderBy(...PLATFORM_SORT[opts.sort])
      .offset((opts.page - 1) * opts.pageSize)
      .limit(opts.pageSize),
    db
      .select({ month: sql<string>`to_char(${medicalRepresentatives.createdAt} at time zone 'UTC', 'YYYY-MM')`, n: count() })
      .from(medicalRepresentatives)
      .where(gte(medicalRepresentatives.createdAt, opts.since))
      .groupBy(sql`1`),
  ]);
  return { total: Number(total), counts, rows, signups: new Map(signups.map((s) => [s.month, Number(s.n)])) };
}

export type RepFigures = {
  clinics: Map<string, number>;
  referred: Map<string, number>;
  sponsoring: Map<string, number>;
  visits: Map<string, { total: number; completed: number }>;
  teams: Map<string, { name: string; seats: number; expiresAt: Date | null }>;
  logins: Map<string, Date | null>;
};

/** Clinic, referral, sponsorship and visit counts, teams and last logins for these reps. */
export async function platformRepFigures(reps: RepRow[], db: DbOrTx = getDb()): Promise<RepFigures> {
  const ids = reps.map((r) => r.id);
  const teamIds = hexes(reps.map((r) => r.teamId));
  const userIds = hexes(reps.map((r) => r.userId));
  const empty = Promise.resolve([] as never[]);
  const [clinics, referred, sponsoring, visits, teams, logins] = await Promise.all([
    ids.length
      ? db.select({ id: repTenants.repId, n: count() }).from(repTenants).where(inArray(repTenants.repId, ids)).groupBy(repTenants.repId)
      : empty,
    ids.length
      ? db.select({ id: tenants.referralRepId, n: count() }).from(tenants).where(inArray(tenants.referralRepId, ids)).groupBy(tenants.referralRepId)
      : empty,
    ids.length
      ? db
          .select({ id: clinicSponsorships.repId, n: count() })
          .from(clinicSponsorships)
          .where(and(inArray(clinicSponsorships.repId, ids), eq(clinicSponsorships.status, 'accepted')))
          .groupBy(clinicSponsorships.repId)
      : empty,
    // Visits carry medicalRepresentativeId, or only the rep's userId on older records.
    ids.length
      ? db
          .select({
            rep: medicalRepresentativeVisits.medicalRepresentativeId,
            user: medicalRepresentativeVisits.userId,
            total: count(),
            completed: sql<number>`count(*) filter (where ${medicalRepresentativeVisits.status} = 'completed')`,
          })
          .from(medicalRepresentativeVisits)
          .where(
            or(
              inArray(medicalRepresentativeVisits.medicalRepresentativeId, ids),
              userIds.length ? inArray(medicalRepresentativeVisits.userId, userIds) : undefined
            )
          )
          .groupBy(medicalRepresentativeVisits.medicalRepresentativeId, medicalRepresentativeVisits.userId)
      : empty,
    teamIds.length
      ? db
          .select({ id: repTeams.id, name: repTeams.name, seats: repTeams.subscriptionSeats, expiresAt: repTeams.subscriptionExpiresAt })
          .from(repTeams)
          .where(inArray(repTeams.id, teamIds))
      : empty,
    userIds.length ? db.select({ id: users.id, lastLogin: users.lastLogin }).from(users).where(inArray(users.id, userIds)) : empty,
  ]);
  const repByUser = new Map(reps.filter((r) => r.userId).map((r) => [r.userId!, r.id]));
  const visitsBy = new Map<string, { total: number; completed: number }>();
  for (const v of visits as { rep: string | null; user: string; total: number; completed: number }[]) {
    const rep = v.rep ?? repByUser.get(v.user);
    if (!rep) continue;
    const cur = visitsBy.get(rep) ?? { total: 0, completed: 0 };
    visitsBy.set(rep, { total: cur.total + Number(v.total), completed: cur.completed + Number(v.completed) });
  }
  const toMap = (rows: { id: string | null; n: number }[]) => new Map(rows.filter((r) => r.id).map((r) => [r.id!, Number(r.n)]));
  return {
    clinics: toMap(clinics as { id: string; n: number }[]),
    referred: toMap(referred as { id: string | null; n: number }[]),
    sponsoring: toMap(sponsoring as { id: string; n: number }[]),
    visits: visitsBy,
    teams: new Map((teams as { id: string; name: string; seats: number | null; expiresAt: Date | null }[]).map((t) => [t.id, { name: t.name, seats: t.seats ?? 0, expiresAt: t.expiresAt }])),
    logins: new Map((logins as { id: string; lastLogin: Date | null }[]).map((u) => [u.id, u.lastLogin])),
  };
}

/** Everything the platform rep detail page shows beyond the profile itself. */
export async function platformRepExtras(rep: RepRow, since: Date, db: DbOrTx = getDb()) {
  const repMatch = or(
    eq(medicalRepresentativeVisits.medicalRepresentativeId, rep.id),
    rep.userId ? eq(medicalRepresentativeVisits.userId, rep.userId) : undefined
  );
  const [payments, team, login, clinics, sponsorships, codes, byStatus, byMonth] = await Promise.all([
    paymentsOf(rep.id, db),
    rep.teamId
      ? db
          .select({ name: repTeams.name, seats: repTeams.subscriptionSeats, expiresAt: repTeams.subscriptionExpiresAt })
          .from(repTeams)
          .where(eq(repTeams.id, rep.teamId))
          .limit(1)
      : Promise.resolve([]),
    rep.userId ? db.select({ lastLogin: users.lastLogin }).from(users).where(eq(users.id, rep.userId)).limit(1) : Promise.resolve([]),
    db
      .select({ id: tenants.id, name: tenants.name, displayName: tenants.displayName, subdomain: tenants.subdomain, referralRepId: tenants.referralRepId })
      .from(tenants)
      .innerJoin(repTenants, eq(repTenants.tenantId, tenants.id))
      .where(eq(repTenants.repId, rep.id))
      .orderBy(asc(tenants.name), asc(tenants.id)),
    db
      .select({
        id: clinicSponsorships.id,
        tenantId: clinicSponsorships.tenantId,
        status: clinicSponsorships.status,
        paidThrough: clinicSponsorships.paidThrough,
        createdAt: clinicSponsorships.createdAt,
        // Outer columns written out in full: a bare one binds to the subquery's own table.
        clinic: sql<string | null>`(select coalesce(nullif(t.display_name, ''), t.name) from ${tenants} t where t.id = "clinic_sponsorships"."tenant_id")`,
        payments: sql<number>`(select count(*)::int from ${clinicSponsorshipPayments} p where p.sponsorship_id = "clinic_sponsorships"."id")`,
      })
      .from(clinicSponsorships)
      .where(eq(clinicSponsorships.repId, rep.id))
      .orderBy(desc(clinicSponsorships.createdAt), desc(clinicSponsorships.id))
      .limit(50),
    db
      .select({ code: repReferralCodes.code, source: repReferralCodes.source, status: repReferralCodes.status, uses: repReferralCodes.uses, maxUses: repReferralCodes.maxUses })
      .from(repReferralCodes)
      .where(eq(repReferralCodes.repId, rep.id))
      .orderBy(desc(repReferralCodes.createdAt), desc(repReferralCodes.id)),
    db
      .select({ status: medicalRepresentativeVisits.status, n: count() })
      .from(medicalRepresentativeVisits)
      .where(repMatch)
      .groupBy(medicalRepresentativeVisits.status),
    db
      .select({
        month: sql<string>`to_char(${medicalRepresentativeVisits.date} at time zone 'UTC', 'YYYY-MM')`,
        done: sql<boolean>`${medicalRepresentativeVisits.status} = 'completed'`,
        n: count(),
      })
      .from(medicalRepresentativeVisits)
      .where(and(repMatch, gte(medicalRepresentativeVisits.date, since)))
      .groupBy(sql`1`, sql`2`),
  ]);
  return {
    payments,
    team: (team as { name: string; seats: number | null; expiresAt: Date | null }[])[0] ?? null,
    lastLogin: (login as { lastLogin: Date | null }[])[0]?.lastLogin ?? null,
    clinics,
    sponsorships,
    codes,
    byStatus: byStatus.map((s) => ({ status: s.status, n: Number(s.n) })),
    byMonth: byMonth.map((m) => ({ month: m.month, done: !!m.done, n: Number(m.n) })),
  };
}
