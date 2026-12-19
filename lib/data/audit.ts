import 'server-only';

import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { auditLogArchives, auditLogs, patients, patientTenants, users } from '@/lib/db/schema';

/**
 * Audit trail writes and the "was this already logged" check (Postgres).
 * Replaces models/AuditLog and models/AuditLogArchive: the writes in lib/audit.ts, the reads
 * for the audit-log pages (lib/audit-log-query.ts) and the archiving (lib/audit-archive.ts).
 */

export type AuditLogInsert = typeof auditLogs.$inferInsert;

export async function insertAuditLog(entry: AuditLogInsert, db: DbOrTx = getDb()): Promise<void> {
  await db.insert(auditLogs).values(entry);
}

/** Fields an existing entry must match, for de-duplicating repeated events. */
export type AuditMatch = {
  tenantId?: string;
  userId?: string;
  userRole?: string;
  action?: AuditLogInsert['action'];
  resource?: AuditLogInsert['resource'];
  resourceId?: string;
  dataSubject?: string;
  /** Each key must equal this value inside `metadata` (jsonb containment). */
  metadata?: Record<string, string | number | boolean>;
};

/** True when an entry matching `match` was written at or after `since`. */
export async function auditEntryExistsSince(match: AuditMatch, since: Date, db: DbOrTx = getDb()): Promise<boolean> {
  const conds: SQL[] = [gte(auditLogs.timestamp, since)];
  if (match.tenantId !== undefined) conds.push(eq(auditLogs.tenantId, match.tenantId));
  if (match.userId !== undefined) conds.push(eq(auditLogs.userId, match.userId));
  if (match.userRole !== undefined) conds.push(eq(auditLogs.userRole, match.userRole));
  if (match.action !== undefined) conds.push(eq(auditLogs.action, match.action));
  if (match.resource !== undefined) conds.push(eq(auditLogs.resource, match.resource));
  if (match.resourceId !== undefined) conds.push(eq(auditLogs.resourceId, match.resourceId));
  if (match.dataSubject !== undefined) conds.push(eq(auditLogs.dataSubject, match.dataSubject));
  if (match.metadata && Object.keys(match.metadata).length) {
    conds.push(sql`${auditLogs.metadata} @> ${JSON.stringify(match.metadata)}::jsonb`);
  }
  const [row] = await db.select({ one: sql<number>`1` }).from(auditLogs).where(and(...conds)).limit(1);
  return !!row;
}

// ---------------------------------------------------------------------------------------------
// Reads for the audit log pages (lib/audit-log-query.ts builds the filter)
// ---------------------------------------------------------------------------------------------

export type AuditLogRow = typeof auditLogs.$inferSelect;

/** The count stops here: past it the page says "10,000+" and deeper pages aren't offered. */
export const AUDIT_COUNT_CAP = 10_000;

/**
 * One page of entries, newest first, and how many match up to AUDIT_COUNT_CAP (`capped` when
 * there are more). The count reads at most cap + 1 index entries instead of every match.
 */
export async function auditLogPage(
  where: SQL,
  offset: number,
  limit: number,
  db: DbOrTx = getDb()
): Promise<{ rows: AuditLogRow[]; total: number; capped: boolean }> {
  const matches = db.select({ one: sql`1` }).from(auditLogs).where(where).limit(AUDIT_COUNT_CAP + 1).as('matches');
  const [rows, [totals]] = await Promise.all([
    db.select().from(auditLogs).where(where).orderBy(desc(auditLogs.timestamp), desc(auditLogs.id)).offset(offset).limit(limit),
    db.select({ n: count() }).from(matches),
  ]);
  const n = Number(totals?.n ?? 0);
  return { rows, total: Math.min(n, AUDIT_COUNT_CAP), capped: n > AUDIT_COUNT_CAP };
}

/** The clinic's accounts among these ids (a removed account is simply missing). */
export async function auditPeople(ids: string[], tenantId: string, db: DbOrTx = getDb()) {
  if (!ids.length) return [];
  return db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(and(inArray(users.id, ids), eq(users.tenantId, tenantId)));
}

/** The clinic's patients among these ids. */
export async function auditPatients(ids: string[], tenantId: string, db: DbOrTx = getDb()) {
  if (!ids.length) return [];
  return db
    .select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName, patientCode: patients.patientCode })
    .from(patients)
    .where(
      and(
        inArray(patients.id, ids),
        sql`exists (select 1 from ${patientTenants} pt where pt.patient_id = ${patients.id} and pt.tenant_id = ${tenantId})`
      )
    );
}

/**
 * The audit-log figures for [start, end]: entries and refused per clinic day (in `tz`), entries
 * per action, failed and failed sign-ins, how many entries name a patient, the distinct patients
 * opened (actions in `openedActions`) and by whom, and the clinic's oldest entry.
 */
export async function auditInsights(tenantId: string, start: Date, end: Date, tz: string, openedActions: readonly string[], db: DbOrTx = getDb()) {
  const window = and(eq(auditLogs.tenantId, tenantId), gte(auditLogs.timestamp, start), lte(auditLogs.timestamp, end))!;
  const opened = and(window, isNotNull(auditLogs.dataSubject), inArray(auditLogs.action, openedActions as AuditLogInsert['action'][]))!;
  const day = sql<string>`to_char(${auditLogs.timestamp} at time zone ${tz}, 'YYYY-MM-DD')`;
  const [perDay, perAction, [counts], openedBy, [oldest], [openedCount]] = await Promise.all([
    db
      .select({ date: day, entries: count(), refused: sql<number>`count(*) filter (where ${auditLogs.action} = 'access_denied')::int` })
      .from(auditLogs)
      .where(window)
      // By position: the zone is a bound parameter, so the expression repeated would not match.
      .groupBy(sql`1`),
    db.select({ action: auditLogs.action, n: count() }).from(auditLogs).where(window).groupBy(auditLogs.action),
    db
      .select({
        failed: sql<number>`count(*) filter (where not ${auditLogs.success})::int`,
        failedSignIns: sql<number>`count(*) filter (where ${auditLogs.action} = 'login' and not ${auditLogs.success})::int`,
        aboutPatients: sql<number>`count(*) filter (where ${auditLogs.dataSubject} is not null)::int`,
      })
      .from(auditLogs)
      .where(window),
    db
      .select({ userId: auditLogs.userId, patients: sql<number>`count(distinct ${auditLogs.dataSubject})::int` })
      .from(auditLogs)
      .where(opened)
      .groupBy(auditLogs.userId)
      .orderBy(sql`2 desc`),
    db.select({ timestamp: auditLogs.timestamp }).from(auditLogs).where(eq(auditLogs.tenantId, tenantId)).orderBy(asc(auditLogs.timestamp)).limit(1),
    db.select({ n: sql<number>`count(distinct ${auditLogs.dataSubject})::int` }).from(auditLogs).where(opened),
  ]);
  return {
    perDay,
    perAction,
    failed: counts?.failed ?? 0,
    failedSignIns: counts?.failedSignIns ?? 0,
    aboutPatients: counts?.aboutPatients ?? 0,
    openedBy,
    patientsOpened: openedCount?.n ?? 0,
    oldest: oldest?.timestamp ?? null,
  };
}

/** Every account of the clinic, by name, for the "Who" filter. */
export async function clinicAccounts(tenantId: string, db: DbOrTx = getDb()) {
  return db
    .select({ id: users.id, name: users.name, email: users.email, status: users.status })
    .from(users)
    .where(eq(users.tenantId, tenantId))
    .orderBy(asc(users.name));
}

/** The latest 100 entries naming the patient, each with the account that made it. */
export async function patientAccessLog(tenantId: string, patientId: string, db: DbOrTx = getDb()) {
  return db
    .select({ entry: auditLogs, user: { id: users.id, name: users.name, email: users.email } })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.userId))
    .where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.dataSubject, patientId)))
    .orderBy(desc(auditLogs.timestamp))
    .limit(100);
}

// ---------------------------------------------------------------------------------------------
// Archives (lib/audit-archive.ts)
// ---------------------------------------------------------------------------------------------

/** null means platform entries, which belong to no clinic. */
const ownerIs = (col: typeof auditLogs.tenantId | typeof auditLogArchives.tenantId, tenantId: string | null) =>
  tenantId ? eq(col, tenantId) : isNull(col);

export async function oldestAuditEntryBefore(tenantId: string | null, cutoff: Date, db: DbOrTx = getDb()): Promise<Date | null> {
  const [row] = await db
    .select({ timestamp: auditLogs.timestamp })
    .from(auditLogs)
    .where(and(ownerIs(auditLogs.tenantId, tenantId), lt(auditLogs.timestamp, cutoff)))
    .orderBy(asc(auditLogs.timestamp))
    .limit(1);
  return row?.timestamp ?? null;
}

export async function auditEntriesBetween(tenantId: string | null, start: Date, end: Date, db: DbOrTx = getDb()): Promise<AuditLogRow[]> {
  return db
    .select()
    .from(auditLogs)
    .where(and(ownerIs(auditLogs.tenantId, tenantId), gte(auditLogs.timestamp, start), lt(auditLogs.timestamp, end)))
    .orderBy(asc(auditLogs.timestamp), asc(auditLogs.id));
}

/** Record the archive file and remove exactly the archived entries, in one transaction. */
export async function recordAuditArchive(archive: typeof auditLogArchives.$inferInsert, entryIds: string[]): Promise<number> {
  return getDb().transaction(async (tx) => {
    await tx.insert(auditLogArchives).values(archive);
    let deleted = 0;
    for (let i = 0; i < entryIds.length; i += 1000) {
      const gone = await tx.delete(auditLogs).where(inArray(auditLogs.id, entryIds.slice(i, i + 1000))).returning({ id: auditLogs.id });
      deleted += gone.length;
    }
    return deleted;
  });
}

/** Archives whose month is before `month` ("YYYY-MM"). */
export async function archivesBefore(tenantId: string | null, month: string, db: DbOrTx = getDb()) {
  return db
    .select({ id: auditLogArchives.id, pathname: auditLogArchives.pathname })
    .from(auditLogArchives)
    .where(and(ownerIs(auditLogArchives.tenantId, tenantId), lt(auditLogArchives.month, month)));
}

export async function deleteAuditArchive(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db.delete(auditLogArchives).where(eq(auditLogArchives.id, id));
}

export async function listAuditArchives(tenantId: string, db: DbOrTx = getDb()) {
  return db
    .select({
      id: auditLogArchives.id,
      month: auditLogArchives.month,
      entries: auditLogArchives.entries,
      bytes: auditLogArchives.bytes,
      firstAt: auditLogArchives.firstAt,
      lastAt: auditLogArchives.lastAt,
      createdAt: auditLogArchives.createdAt,
    })
    .from(auditLogArchives)
    .where(eq(auditLogArchives.tenantId, tenantId))
    .orderBy(desc(auditLogArchives.month), desc(auditLogArchives.createdAt));
}

export async function getAuditArchive(id: string, tenantId: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({ month: auditLogArchives.month, pathname: auditLogArchives.pathname, entries: auditLogArchives.entries })
    .from(auditLogArchives)
    .where(and(eq(auditLogArchives.id, id), eq(auditLogArchives.tenantId, tenantId)))
    .limit(1);
  return row ?? null;
}
