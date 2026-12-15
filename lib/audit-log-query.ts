import 'server-only';
import { and, eq, ilike, inArray, isNotNull, lte, gte, or, type SQL } from 'drizzle-orm';
import { auditLogs } from '@/lib/db/schema';
import { isHexId } from '@/lib/db/ids';
import { auditPatients, auditPeople, type AuditLogRow } from '@/lib/data/audit';
import { parseDateParam } from '@/app/api/reports/_lib/report-range';
import { KIND_ACTIONS, isAuditKind, isAuditResource, isAuditShow, type AuditRow, type AuditShow } from '@/lib/audit-log';

/**
 * The audit log's filters, read from a query string the same way by the list and the CSV
 * export, so a download always holds exactly the entries the page was showing.
 */

/** LIKE pattern for a literal substring: %, _ and \ escaped. */
const likeContains = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

function showClause(show: AuditShow): SQL {
  switch (show) {
    case 'patient':
      return isNotNull(auditLogs.dataSubject);
    case 'refused':
      return eq(auditLogs.action, 'access_denied');
    case 'failed-sign-in':
      return and(eq(auditLogs.action, 'login'), eq(auditLogs.success, false))!;
    case 'failed':
      return eq(auditLogs.success, false);
  }
}

export function buildAuditFilter(params: URLSearchParams, tenantId: string, tz: string): { where: SQL } | { error: string } {
  const conds: SQL[] = [eq(auditLogs.tenantId, tenantId)];

  const kind = params.get('kind');
  if (kind) {
    if (!isAuditKind(kind)) return { error: 'Unknown kind of entry' };
    conds.push(inArray(auditLogs.action, KIND_ACTIONS[kind] as AuditLogRow['action'][]));
  }
  const show = params.get('show');
  if (show) {
    if (!isAuditShow(show)) return { error: 'Unknown filter' };
    conds.push(showClause(show));
  }
  const resource = params.get('resource');
  if (resource) {
    if (!isAuditResource(resource)) return { error: 'Unknown record type' };
    conds.push(eq(auditLogs.resource, resource));
  }
  for (const [param, column] of [
    ['user', auditLogs.userId],
    ['patient', auditLogs.dataSubject],
    ['resourceId', auditLogs.resourceId],
  ] as const) {
    const value = params.get(param);
    if (!value) continue;
    if (!isHexId(value)) return { error: 'Invalid id filter' };
    conds.push(eq(column, value.toLowerCase()));
  }

  const from = params.get('from');
  const to = params.get('to');
  if (from || to) {
    const start = parseDateParam(from, tz, 'start');
    const end = parseDateParam(to, tz, 'end');
    if ((from && !start) || (to && !end)) return { error: 'Those dates aren’t valid' };
    if (start && end && start > end) return { error: 'The “from” date is after the “to” date' };
    if (start) conds.push(gte(auditLogs.timestamp, start));
    if (end) conds.push(lte(auditLogs.timestamp, end));
  }

  const search = params.get('search')?.trim().slice(0, 100);
  if (search) {
    // userEmail also holds the address typed in a sign-in with no account, so those are findable.
    const pattern = likeContains(search);
    conds.push(
      or(
        ilike(auditLogs.description, pattern),
        ilike(auditLogs.userEmail, pattern),
        ilike(auditLogs.errorMessage, pattern),
        ilike(auditLogs.requestPath, pattern)
      )!
    );
  }

  return { where: and(...conds)! };
}

export function roleWords(role: string | null | undefined): string | null {
  if (!role) return null;
  const words = role.replace(/[-_]/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Names the person and the patient on each entry (looked up, so a removed one is said so). */
export async function shapeAuditRows(logs: AuditLogRow[], tenantId: string): Promise<AuditRow[]> {
  const userIds = [...new Set(logs.map((l) => l.userId).filter((v): v is string => !!v))];
  const patientIds = [...new Set(logs.map((l) => l.dataSubject).filter((v): v is string => !!v))];
  const [users, patients] = await Promise.all([auditPeople(userIds, tenantId), auditPatients(patientIds, tenantId)]);
  const userById = new Map(users.map((u) => [u.id, u]));
  const patientById = new Map(patients.map((p) => [p.id, p]));

  return logs.map((l) => {
    const uid = l.userId ?? null;
    const u = uid ? userById.get(uid) : undefined;
    const pid = l.dataSubject ?? null;
    const p = pid ? patientById.get(pid) : undefined;
    const patientName = p ? `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim() || 'Unnamed patient' : null;
    // The patient portal has no staff account: the patient is the one acting.
    const byPatient = !uid && l.userRole === 'patient';
    // Nor does the MyClinicSoft team writing in support chat (SUPPORT_AUDIT_ROLE in lib/support-chat.ts).
    const bySupport = !uid && l.userRole === 'platform-support';
    return {
      _id: l.id,
      at: l.timestamp.toISOString(),
      action: l.action,
      resource: l.resource,
      resourceId: l.resourceId ?? null,
      success: l.success !== false,
      description: l.description?.trim() || null,
      errorMessage: l.errorMessage?.trim() || null,
      isSensitive: !!l.isSensitive,
      // No user id: a sign-in attempt with an email that has no account.
      user: {
        _id: uid,
        name: u?.name?.trim() || (byPatient ? patientName : bySupport ? 'MyClinicSoft Support' : null),
        email: u?.email || l.userEmail || null,
        role: uid ? roleWords(l.userRole) : byPatient ? 'Patient, in the portal' : bySupport ? 'MyClinicSoft team' : 'No account',
      },
      patient: p && patientName ? { _id: p.id, name: patientName, code: p.patientCode ?? null } : null,
      patientMissing: !!pid && !p,
      ipAddress: l.ipAddress && l.ipAddress !== 'unknown' ? l.ipAddress.split(',')[0].trim() : null,
      userAgent: l.userAgent && l.userAgent !== 'unknown' ? l.userAgent : null,
      requestMethod: l.requestMethod || null,
      requestPath: l.requestPath || null,
      changes: Array.isArray(l.changes) ? l.changes : [],
      metadata: l.metadata && typeof l.metadata === 'object' && Object.keys(l.metadata).length ? l.metadata : null,
    };
  });
}
