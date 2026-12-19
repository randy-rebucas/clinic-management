import 'server-only';

import { and, asc, count, desc, eq, gte, inArray, lte, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { auditLogs, roles, users } from '@/lib/db/schema';

/** The account figures on /admin (lib/admin-overview.ts). "Live" means not closed (inactive). */
export async function adminAccountFigures(tenantId: string, now: Date, idleBefore: Date, weekAgo: Date, db: DbOrTx = getDb()) {
  const live = and(eq(users.tenantId, tenantId), sql`${users.status} is distinct from 'inactive'`)!;
  const iso = (d: Date) => sql`${d.toISOString()}::timestamptz`;
  const [byStatus, byRole, [figures], adminsWithoutTwoStep] = await Promise.all([
    db.select({ status: users.status, n: count() }).from(users).where(eq(users.tenantId, tenantId)).groupBy(users.status),
    db
      .select({ role: sql<string | null>`coalesce(${roles.displayName}, ${roles.name})`, n: count() })
      .from(users)
      .leftJoin(roles, eq(roles.id, users.roleId))
      .where(live)
      .groupBy(sql`1`),
    db
      .select({
        invitesWaiting: sql<number>`count(*) filter (where ${users.mustSetPassword} and (${users.inviteExpiresAt} >= ${iso(now)} or ${users.inviteExpiresAt} is null))::int`,
        invitesExpired: sql<number>`count(*) filter (where ${users.mustSetPassword} and ${users.inviteExpiresAt} < ${iso(now)})::int`,
        withTwoStep: sql<number>`count(*) filter (where ${users.totpEnabled})::int`,
        signedInWeek: sql<number>`count(*) filter (where ${users.lastLogin} >= ${iso(weekAgo)})::int`,
      })
      .from(users)
      .where(live),
    db
      .select({ id: users.id, name: users.name })
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      // Postgres roles have no 'owner' (Mongo matched admin|owner).
      .where(and(live, eq(roles.name, 'admin'), sql`${users.totpEnabled} is not true`, sql`${users.mustSetPassword} is not true`))
      .orderBy(asc(users.name)),
  ]);
  const [idle] = await db
    .select({ n: count() })
    .from(users)
    .where(
      and(
        eq(users.tenantId, tenantId),
        eq(users.status, 'active'),
        sql`${users.mustSetPassword} is not true`,
        or(lte(users.lastLogin, idleBefore), and(sql`${users.lastLogin} is null`, lte(users.createdAt, idleBefore)))
      )
    );
  return {
    byStatus,
    byRole,
    invitesWaiting: figures?.invitesWaiting ?? 0,
    invitesExpired: figures?.invitesExpired ?? 0,
    withTwoStep: figures?.withTwoStep ?? 0,
    signedInWeek: figures?.signedInWeek ?? 0,
    adminsWithoutTwoStep,
    idle: idle?.n ?? 0,
  };
}

/** Successful sign-ins and refused access per clinic day (in `tz`) in [start, end]. */
export async function signInsAndRefusalsPerDay(tenantId: string, start: Date, end: Date, tz: string, db: DbOrTx = getDb()) {
  return db
    .select({ day: sql<string>`to_char(${auditLogs.timestamp} at time zone ${tz}, 'YYYY-MM-DD')`, action: auditLogs.action, n: count() })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.tenantId, tenantId),
        gte(auditLogs.timestamp, start),
        lte(auditLogs.timestamp, end),
        // Refused sign-ins are logged as unsuccessful logins; only real ones count here.
        or(and(eq(auditLogs.action, 'login'), eq(auditLogs.success, true)), eq(auditLogs.action, 'access_denied'))
      )
    )
    .groupBy(sql`1`, sql`2`);
}

/** The latest administrative entries: the given actions, and account or system changes. */
export async function latestAdminActivity(tenantId: string, actions: string[], limit: number, db: DbOrTx = getDb()) {
  const changes = ['create', 'update', 'delete'] as const;
  return db
    .select({
      id: auditLogs.id,
      userId: auditLogs.userId,
      userEmail: auditLogs.userEmail,
      action: auditLogs.action,
      resource: auditLogs.resource,
      description: auditLogs.description,
      success: auditLogs.success,
      timestamp: auditLogs.timestamp,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.tenantId, tenantId),
        or(
          inArray(auditLogs.action, actions as (typeof auditLogs.$inferSelect)['action'][]),
          and(eq(auditLogs.resource, 'user'), inArray(auditLogs.action, [...changes])),
          and(eq(auditLogs.resource, 'system'), inArray(auditLogs.action, [...changes]))
        )
      )
    )
    .orderBy(desc(auditLogs.timestamp))
    .limit(limit);
}

/** The newest settings change: who made it (if still an account) and what it changed. */
export async function lastSettingsChange(tenantId: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({
      changes: auditLogs.changes,
      description: auditLogs.description,
      timestamp: auditLogs.timestamp,
      userName: users.name,
      userEmail: auditLogs.userEmail,
    })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.userId))
    .where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.resource, 'settings')))
    .orderBy(desc(auditLogs.timestamp))
    .limit(1);
  return row ?? null;
}

/** Round trip to the database, in ms; throws when it does not answer. */
export async function pingPostgres(db: DbOrTx = getDb()): Promise<void> {
  await db.execute(sql`select 1`);
}
