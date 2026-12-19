import 'server-only';

import { and, asc, eq, gt, inArray, isNull, like, lte, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import {
  activationCodes,
  emcrAccessRequests,
  emcrAccountDependents,
  emcrAccounts,
  emcrInvites,
  healthSummaryShareLinks,
  type EmcrActivationHistoryEntry,
} from '@/lib/db/schema';

/**
 * eMCR accounts (Postgres): one verified phone number holding the person's own clinic records
 * and the records they manage. Storage for lib/emcr/account.ts, session.ts, password.ts and
 * login-id.ts, and the account half of app/lib/dal.ts.
 *
 * Reads come back in the shape the Mongo `.lean()` gave (absent fields left out), with ids as
 * strings.
 */

export type EmcrPlan = 'basic' | 'plus';

export type EmcrDependent = {
  patientId: string;
  relationship?: string;
  source: 'phone_dob' | 'clinic';
  tenantId?: string;
  addedAt: Date;
};

export type EmcrAccountLean = {
  _id: string;
  phone?: string;
  selfPatientId?: string;
  dependents?: EmcrDependent[];
  activation?: { plan?: EmcrPlan; activatedAt?: Date; expiresAt?: Date; remindersSent?: string[] };
  passwordSetAt?: Date;
  passwordSetBy?: 'user' | 'staff';
  mustChangePassword?: boolean;
  passwordTenantId?: string;
  loginId?: string;
  termsAcceptedAt?: Date;
  disabled?: boolean;
  sessionVersion?: number;
};

type AccountRow = typeof emcrAccounts.$inferSelect;

const leanColumns = {
  id: emcrAccounts.id,
  phone: emcrAccounts.phone,
  selfPatientId: emcrAccounts.selfPatientId,
  passwordSetAt: emcrAccounts.passwordSetAt,
  passwordSetBy: emcrAccounts.passwordSetBy,
  mustChangePassword: emcrAccounts.mustChangePassword,
  passwordTenantId: emcrAccounts.passwordTenantId,
  loginId: emcrAccounts.loginId,
  termsAcceptedAt: emcrAccounts.termsAcceptedAt,
  activationPlan: emcrAccounts.activationPlan,
  activationActivatedAt: emcrAccounts.activationActivatedAt,
  activationExpiresAt: emcrAccounts.activationExpiresAt,
  activationRemindersSent: emcrAccounts.activationRemindersSent,
  disabled: emcrAccounts.disabled,
  sessionVersion: emcrAccounts.sessionVersion,
};

type LeanRow = Pick<AccountRow, keyof typeof leanColumns>;

function toLean(row: LeanRow, dependents: EmcrDependent[]): EmcrAccountLean {
  const out: EmcrAccountLean = { _id: row.id, dependents, sessionVersion: row.sessionVersion };
  if (row.phone != null) out.phone = row.phone;
  if (row.selfPatientId != null) out.selfPatientId = row.selfPatientId;
  if (row.passwordSetAt != null) out.passwordSetAt = row.passwordSetAt;
  if (row.passwordSetBy != null) out.passwordSetBy = row.passwordSetBy;
  if (row.mustChangePassword != null) out.mustChangePassword = row.mustChangePassword;
  if (row.passwordTenantId != null) out.passwordTenantId = row.passwordTenantId;
  if (row.loginId != null) out.loginId = row.loginId;
  if (row.termsAcceptedAt != null) out.termsAcceptedAt = row.termsAcceptedAt;
  if (row.disabled != null) out.disabled = row.disabled;
  if (row.activationPlan != null || row.activationExpiresAt != null) {
    out.activation = {};
    if (row.activationPlan != null) out.activation.plan = row.activationPlan;
    if (row.activationActivatedAt != null) out.activation.activatedAt = row.activationActivatedAt;
    if (row.activationExpiresAt != null) out.activation.expiresAt = row.activationExpiresAt;
    if (row.activationRemindersSent != null) out.activation.remindersSent = row.activationRemindersSent;
  }
  return out;
}

async function dependentsOf(accountIds: string[], db: DbOrTx): Promise<Map<string, EmcrDependent[]>> {
  const byAccount = new Map<string, EmcrDependent[]>(accountIds.map((id) => [id, []]));
  if (!accountIds.length) return byAccount;
  const rows = await db
    .select()
    .from(emcrAccountDependents)
    .where(inArray(emcrAccountDependents.accountId, accountIds))
    .orderBy(asc(emcrAccountDependents.position));
  for (const d of rows) {
    const dep: EmcrDependent = { patientId: d.patientId, source: d.source, addedAt: d.addedAt };
    if (d.relationship != null) dep.relationship = d.relationship;
    if (d.tenantId != null) dep.tenantId = d.tenantId;
    byAccount.get(d.accountId)?.push(dep);
  }
  return byAccount;
}

async function readAccounts(where: SQL, db: DbOrTx, limit?: number): Promise<EmcrAccountLean[]> {
  const query = db.select(leanColumns).from(emcrAccounts).where(where).orderBy(asc(emcrAccounts.id));
  const rows = limit ? await query.limit(limit) : await query;
  const deps = await dependentsOf(rows.map((r) => r.id), db);
  return rows.map((r) => toLean(r, deps.get(r.id) ?? []));
}

export type EmcrAccountLookup = { id: string } | { phone: string } | { loginId: string } | { selfPatientIds: unknown[] };

function lookupFilter(by: EmcrAccountLookup): SQL | null {
  if ('id' in by) return isHexId(String(by.id)) ? eq(emcrAccounts.id, String(by.id).toLowerCase()) : null;
  if ('phone' in by) return eq(emcrAccounts.phone, by.phone);
  if ('loginId' in by) return eq(emcrAccounts.loginId, by.loginId);
  const ids = [...new Set(by.selfPatientIds.map(String))].filter(isHexId);
  return ids.length ? inArray(emcrAccounts.selfPatientId, ids) : null;
}

export async function findEmcrAccount(by: EmcrAccountLookup, db: DbOrTx = getDb()): Promise<EmcrAccountLean | null> {
  const where = lookupFilter(by);
  if (!where) return null;
  const [account] = await readAccounts(where, db, 1);
  return account ?? null;
}

/** Enabled accounts whose year ends after `from` and by `to`, soonest first (renewal reminders). */
export async function emcrAccountsExpiringBetween(from: Date, to: Date, limit: number, db: DbOrTx = getDb()): Promise<EmcrAccountLean[]> {
  const rows = await db
    .select(leanColumns)
    .from(emcrAccounts)
    .where(
      and(
        sql`${emcrAccounts.disabled} is not true`,
        gt(emcrAccounts.activationExpiresAt, from),
        lte(emcrAccounts.activationExpiresAt, to)
      )
    )
    .orderBy(asc(emcrAccounts.activationExpiresAt), asc(emcrAccounts.id))
    .limit(limit);
  const deps = await dependentsOf(rows.map((r) => r.id), db);
  return rows.map((r) => toLean(r, deps.get(r.id) ?? []));
}

/** The account and its password hash (null when it has none). */
export async function findEmcrAccountWithPassword(
  by: EmcrAccountLookup,
  db: DbOrTx = getDb()
): Promise<{ account: EmcrAccountLean; password: string | null } | null> {
  const where = lookupFilter(by);
  if (!where) return null;
  const [row] = await db.select({ ...leanColumns, password: emcrAccounts.password }).from(emcrAccounts).where(where).limit(1);
  if (!row) return null;
  const deps = await dependentsOf([row.id], db);
  return { account: toLean(row, deps.get(row.id) ?? []), password: row.password };
}

/** The account for a proven phone, created on first proof. Safe against two first sign-ins at once. */
export async function ensureEmcrAccountByPhone(phone: string, db: DbOrTx = getDb()): Promise<EmcrAccountLean> {
  await db.insert(emcrAccounts).values({ phone }).onConflictDoNothing();
  const account = await findEmcrAccount({ phone }, db);
  if (!account) throw new Error('eMCR account for the phone was not created');
  return account;
}

/** The account whose holder is `selfPatientId`, created without a phone when there is none. */
export async function ensureEmcrAccountForSelf(selfPatientId: string, db: DbOrTx = getDb()): Promise<EmcrAccountLean | null> {
  await db.insert(emcrAccounts).values({ selfPatientId }).onConflictDoNothing();
  return findEmcrAccount({ selfPatientIds: [selfPatientId] }, db);
}

/** Keep the first time the holder agreed to the Terms. */
export async function markEmcrTermsAccepted(id: string, db: DbOrTx = getDb()): Promise<void> {
  if (!isHexId(id)) return;
  await db
    .update(emcrAccounts)
    .set({ termsAcceptedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(emcrAccounts.id, id), isNull(emcrAccounts.termsAcceptedAt)));
}

/**
 * Save a password hash. `tenant`: the clinic a staff password is tied to, `null` to drop the tie,
 * `'keep'` to leave it. Returns whether the account had a password before.
 */
export async function saveEmcrAccountPassword(
  id: string,
  input: { hash: string; by: 'user' | 'staff'; tenant: string | null | 'keep' },
  db: DbOrTx = getDb()
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [before] = await tx.select({ password: emcrAccounts.password }).from(emcrAccounts).where(eq(emcrAccounts.id, id)).for('update');
    if (!before) return false;
    await tx
      .update(emcrAccounts)
      .set({
        password: input.hash,
        passwordSetAt: new Date(),
        passwordSetBy: input.by,
        mustChangePassword: input.by === 'staff',
        ...(input.tenant === 'keep' ? {} : { passwordTenantId: input.tenant }),
        updatedAt: new Date(),
      })
      .where(eq(emcrAccounts.id, id));
    return before.password != null;
  });
}

/** Remove the password and everything about it (a clinic's password, once the phone is proven). */
export async function clearEmcrAccountPassword(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(emcrAccounts)
    .set({ password: null, passwordSetAt: null, passwordSetBy: null, mustChangePassword: null, passwordTenantId: null, updatedAt: new Date() })
    .where(eq(emcrAccounts.id, id));
}

/** What session checks need. Null when there is no such account. */
export async function emcrAccountSessionRow(id: string, db: DbOrTx = getDb()) {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({
      disabled: emcrAccounts.disabled,
      sessionVersion: emcrAccounts.sessionVersion,
      mustChangePassword: emcrAccounts.mustChangePassword,
      passwordSetAt: emcrAccounts.passwordSetAt,
    })
    .from(emcrAccounts)
    .where(eq(emcrAccounts.id, id.toLowerCase()));
  return row ?? null;
}

/**
 * End the account's guardian sessions: bump its session version and revoke the live share links
 * made through it. Returns the new version (0 when there is no such account).
 */
export async function bumpEmcrAccountSessionVersion(id: string, db: DbOrTx = getDb()): Promise<number> {
  if (!isHexId(id)) return 0;
  const accountId = id.toLowerCase();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(emcrAccounts)
      .set({ sessionVersion: sql`${emcrAccounts.sessionVersion} + 1` })
      .where(eq(emcrAccounts.id, accountId))
      .returning({ sessionVersion: emcrAccounts.sessionVersion });
    const now = new Date();
    await tx
      .update(healthSummaryShareLinks)
      .set({ revokedAt: now })
      .where(
        and(
          eq(healthSummaryShareLinks.accountId, accountId),
          isNull(healthSummaryShareLinks.revokedAt),
          gt(healthSummaryShareLinks.expiresAt, now)
        )
      );
    return row?.sessionVersion ?? 0;
  });
}

/** Login IDs already taken by `base` or `base.n`. */
export async function emcrLoginIdsLike(base: string, db: DbOrTx = getDb()): Promise<string[]> {
  const rows = await db
    .select({ loginId: emcrAccounts.loginId })
    .from(emcrAccounts)
    .where(or(eq(emcrAccounts.loginId, base), like(emcrAccounts.loginId, `${base.replace(/[\\%_]/g, '\\$&')}.%`)));
  const pattern = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\.\\d+)?$`);
  return rows.map((r) => r.loginId!).filter((id) => pattern.test(id));
}

/** Set the login ID if the account has none. True when set; a taken ID throws (unique violation). */
export async function setEmcrLoginIdIfNone(id: string, loginId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(emcrAccounts)
    .set({ loginId, updatedAt: new Date() })
    .where(and(eq(emcrAccounts.id, id), isNull(emcrAccounts.loginId)))
    .returning({ id: emcrAccounts.id });
  return rows.length > 0;
}

/** Enabled accounts with a dependent link to any of `patientIds`. */
export async function emcrAccountsManaging(patientIds: unknown[], limit: number, db: DbOrTx = getDb()): Promise<EmcrAccountLean[]> {
  const ids = [...new Set(patientIds.map(String))].filter(isHexId);
  if (!ids.length) return [];
  const linked = sql`exists (select 1 from ${emcrAccountDependents} d where d.account_id = ${sql.raw('"emcr_accounts"."id"')}
    and d.patient_id in ${ids})`;
  return readAccounts(and(linked, sql`${emcrAccounts.disabled} is not true`)!, db, limit);
}

export async function setEmcrSelfPatient(id: string, selfPatientId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(emcrAccounts).set({ selfPatientId, updatedAt: new Date() }).where(eq(emcrAccounts.id, id));
}

/**
 * Fold account `otherId` into `targetId`, which becomes the holder of `selfPatientId`: the other's
 * dependents and activation history move over (its activation too, when `keepOtherActivation`),
 * the rows that named it now name the target, and it is deleted.
 */
export async function mergeEmcrAccountInto(
  targetId: string,
  otherId: string,
  selfPatientId: string,
  keepOtherActivation: boolean,
  db: DbOrTx = getDb()
): Promise<void> {
  await db.transaction(async (tx) => {
    const [other] = await tx.select().from(emcrAccounts).where(eq(emcrAccounts.id, otherId)).for('update');
    if (!other) {
      await setEmcrSelfPatient(targetId, selfPatientId, tx);
      return;
    }
    const [{ next }] = await tx
      .select({ next: sql<number>`coalesce(max(${emcrAccountDependents.position}) + 1, 0)`.mapWith(Number) })
      .from(emcrAccountDependents)
      .where(eq(emcrAccountDependents.accountId, targetId));
    await tx
      .update(emcrAccountDependents)
      .set({ accountId: targetId, position: sql`${emcrAccountDependents.position} + ${next}` })
      .where(eq(emcrAccountDependents.accountId, otherId));
    await tx.update(emcrInvites).set({ usedByAccountId: targetId }).where(eq(emcrInvites.usedByAccountId, otherId));
    await tx.update(emcrAccessRequests).set({ accountId: targetId }).where(eq(emcrAccessRequests.accountId, otherId));
    await tx.update(activationCodes).set({ redeemedById: targetId }).where(eq(activationCodes.redeemedById, otherId));
    await tx.update(healthSummaryShareLinks).set({ accountId: targetId }).where(eq(healthSummaryShareLinks.accountId, otherId));
    await tx.delete(emcrAccounts).where(eq(emcrAccounts.id, otherId));

    const history: EmcrActivationHistoryEntry[] = other.activationHistory ?? [];
    await tx
      .update(emcrAccounts)
      .set({
        selfPatientId,
        ...(keepOtherActivation
          ? {
              activationPlan: other.activationPlan,
              activationActivatedAt: other.activationActivatedAt,
              activationExpiresAt: other.activationExpiresAt,
              activationRemindersSent: other.activationRemindersSent,
            }
          : {}),
        activationHistory: sql`${emcrAccounts.activationHistory} || ${JSON.stringify(history)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(emcrAccounts.id, targetId));
  });
}

/** Access requests from this account still waiting for a clinic. */
export async function pendingEmcrAccessRequests(accountId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(emcrAccessRequests)
    .where(and(eq(emcrAccessRequests.accountId, accountId), eq(emcrAccessRequests.status, 'pending')));
  return row?.n ?? 0;
}

/** Remove the account's dependent links to any of `patientIds`. Returns how many went. */
export async function removeEmcrDependents(accountId: string, patientIds: unknown[], db: DbOrTx = getDb()): Promise<number> {
  const ids = [...new Set(patientIds.map(String))].filter(isHexId);
  if (!ids.length) return 0;
  const removed = await db
    .delete(emcrAccountDependents)
    .where(and(eq(emcrAccountDependents.accountId, accountId), inArray(emcrAccountDependents.patientId, ids)))
    .returning({ id: emcrAccountDependents.id });
  return removed.length;
}

/** The accounts with these ids (any order). */
export async function emcrAccountsByIds(accountIds: unknown[], db: DbOrTx = getDb()): Promise<EmcrAccountLean[]> {
  const ids = [...new Set(accountIds.map(String))].filter(isHexId);
  if (!ids.length) return [];
  return readAccounts(inArray(emcrAccounts.id, ids), db);
}

/**
 * Append dependent links to the account, after its current ones. Without `replace`, a patient
 * the account already lists is skipped; with it, the old link to that patient is dropped first.
 * Returns how many were added.
 */
export async function addEmcrDependents(
  accountId: string,
  dependents: Omit<EmcrDependent, 'addedAt'>[],
  options: { replace?: boolean; now?: Date } = {},
  db: DbOrTx = getDb()
): Promise<number> {
  if (!dependents.length || !isHexId(accountId)) return 0;
  const now = options.now ?? new Date();
  return db.transaction(async (tx) => {
    // Lock the account so parallel additions get distinct positions and no duplicates.
    const [account] = await tx.select({ id: emcrAccounts.id }).from(emcrAccounts).where(eq(emcrAccounts.id, accountId)).for('update');
    if (!account) return 0;
    const wanted = [...new Set(dependents.map((d) => String(d.patientId)))];
    if (options.replace) {
      await tx
        .delete(emcrAccountDependents)
        .where(and(eq(emcrAccountDependents.accountId, accountId), inArray(emcrAccountDependents.patientId, wanted)));
    }
    const current = await tx
      .select({ patientId: emcrAccountDependents.patientId, position: emcrAccountDependents.position })
      .from(emcrAccountDependents)
      .where(eq(emcrAccountDependents.accountId, accountId));
    const have = new Set(current.map((d) => d.patientId));
    let next = current.reduce((max, d) => Math.max(max, d.position + 1), 0);
    const fresh = dependents.filter((d) => {
      const id = String(d.patientId);
      if (have.has(id)) return false;
      have.add(id);
      return true;
    });
    if (!fresh.length) return 0;
    await tx.insert(emcrAccountDependents).values(
      fresh.map((d) => ({
        accountId,
        position: next++,
        patientId: String(d.patientId),
        relationship: d.relationship ?? null,
        source: d.source,
        tenantId: d.tenantId ? String(d.tenantId) : null,
        addedAt: now,
      }))
    );
    return fresh.length;
  });
}

/** Whether any account (disabled or not) holds a dependent link to one of `patientIds`. */
export async function anyEmcrDependentLink(patientIds: unknown[], db: DbOrTx = getDb()): Promise<boolean> {
  const ids = [...new Set(patientIds.map(String))].filter(isHexId);
  if (!ids.length) return false;
  const [row] = await db
    .select({ id: emcrAccountDependents.id })
    .from(emcrAccountDependents)
    .where(inArray(emcrAccountDependents.patientId, ids))
    .limit(1);
  return !!row;
}
