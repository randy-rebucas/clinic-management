import 'server-only';

import { and, eq, gte, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { auditLogs } from '@/lib/db/schema';

/**
 * Audit trail writes and the "was this already logged" check (Postgres).
 * Replaces the AuditLog model calls in lib/audit.ts. Reads for the audit-log pages
 * (lib/audit-log-query.ts, lib/audit-archive.ts) move with the platform domain.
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
