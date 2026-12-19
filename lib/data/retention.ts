import 'server-only';

import { and, count, eq, inArray, lt, ne, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { appointments, auditLogArchives, auditLogs, documents, invoices, labResults, prescriptions, visits } from '@/lib/db/schema';

/**
 * Data retention (lib/automations/data-retention.ts and /api/data-retention): old clinical and
 * billing rows are flagged archived and stay in the database; documents are set to status
 * 'archived'. Audit logs move to archive files instead (lib/audit-archive.ts).
 */

export type FlaggedResource = 'appointments' | 'visits' | 'invoices' | 'lab-results' | 'prescriptions';

const FLAGGED = {
  appointments,
  visits,
  invoices,
  'lab-results': labResults,
  prescriptions,
} as const;

type FlaggedTable = (typeof FLAGGED)[FlaggedResource];

const notArchived = (t: FlaggedTable) => sql`${t.archived} is not true`;

/** Rows a flagged resource would archive now: older than `before`, not archived (invoices: settled only). */
function dueWhere(resource: FlaggedResource, tenantId: string, before: Date): SQL {
  const t = FLAGGED[resource];
  const conds: SQL[] = [eq(t.tenantId, tenantId), lt(t.createdAt, before), notArchived(t)];
  if (resource === 'invoices') conds.push(inArray(invoices.status, ['paid', 'refunded']));
  return and(...conds)!;
}

/** Totals for the status page. `toArchive` uses the same rule the job applies. */
export async function flaggedRetentionCounts(resource: FlaggedResource, tenantId: string, before: Date, db: DbOrTx = getDb()) {
  const t = FLAGGED[resource];
  const [row] = await db
    .select({
      total: count(),
      archived: sql<number>`count(*) filter (where ${t.archived} is true)::int`,
    })
    .from(t)
    .where(eq(t.tenantId, tenantId));
  const [due] = await db.select({ n: count() }).from(t).where(dueWhere(resource, tenantId, before));
  return { total: row?.total ?? 0, archived: row?.archived ?? 0, toArchive: due?.n ?? 0 };
}

export async function documentRetentionCounts(tenantId: string, before: Date, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({
      total: count(),
      archived: sql<number>`count(*) filter (where ${documents.status} = 'archived')::int`,
      toArchive: sql<number>`count(*) filter (where ${documents.uploadDate} < ${before.toISOString()}::timestamptz and ${documents.status} is distinct from 'archived')::int`,
    })
    .from(documents)
    .where(eq(documents.tenantId, tenantId));
  return { total: row?.total ?? 0, archived: row?.archived ?? 0, toArchive: row?.toArchive ?? 0 };
}

/** Audit entries still in the database, entries in archive files, and entries before `monthStart`. */
export async function auditRetentionCounts(tenantId: string, monthStart: Date, db: DbOrTx = getDb()) {
  const [[live], [files]] = await Promise.all([
    db
      .select({
        total: count(),
        before: sql<number>`count(*) filter (where ${auditLogs.timestamp} < ${monthStart.toISOString()}::timestamptz)::int`,
      })
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, tenantId)),
    db
      .select({ entries: sql<number>`coalesce(sum(${auditLogArchives.entries}), 0)::int` })
      .from(auditLogArchives)
      .where(eq(auditLogArchives.tenantId, tenantId)),
  ]);
  return { inDatabase: live?.total ?? 0, toArchive: live?.before ?? 0, inFiles: files?.entries ?? 0 };
}

/**
 * Flag up to batchSize × maxBatches due rows as archived, one bounded batch at a time.
 * Returns how many were flagged.
 */
export async function archiveFlaggedRows(
  resource: FlaggedResource,
  tenantId: string,
  before: Date,
  now: Date,
  batchSize: number,
  maxBatches: number,
  db: DbOrTx = getDb()
): Promise<number> {
  const t = FLAGGED[resource];
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const batch = db.select({ id: t.id }).from(t).where(dueWhere(resource, tenantId, before)).limit(batchSize);
    const done = await db.update(t).set({ archived: true, archivedAt: now }).where(inArray(t.id, batch)).returning({ id: t.id });
    total += done.length;
    if (done.length < batchSize) break;
  }
  return total;
}

/** Set active documents uploaded before `before` to archived, in bounded batches. */
export async function archiveOldDocuments(
  tenantId: string,
  before: Date,
  now: Date,
  batchSize: number,
  maxBatches: number,
  db: DbOrTx = getDb()
): Promise<number> {
  const due = and(eq(documents.tenantId, tenantId), lt(documents.uploadDate, before), eq(documents.status, 'active'))!;
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const batch = db.select({ id: documents.id }).from(documents).where(due).limit(batchSize);
    const done = await db
      .update(documents)
      .set({ status: 'archived', lastModifiedDate: now })
      .where(and(inArray(documents.id, batch), ne(documents.status, 'archived')))
      .returning({ id: documents.id });
    total += done.length;
    if (done.length < batchSize) break;
  }
  return total;
}
