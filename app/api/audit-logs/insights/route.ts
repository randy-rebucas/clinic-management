import { NextResponse } from 'next/server';
import { auditInsights, clinicAccounts } from '@/lib/data/audit';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeInTz, dayRangeOffsetInTz, formatInTz } from '@/lib/tz';
import { AUDIT_KINDS, INSIGHT_DAYS, KIND_ACTIONS, kindOf, type AuditInsights, type AuditKind } from '@/lib/audit-log';

/**
 * GET /api/audit-logs/insights — clinic administrators only. The last 30 days of the audit
 * log in figures: entries and refused access per clinic day, entries per kind, refused and
 * failed counts, and who opened the most patients' records. Never narrowed by the list's
 * filters. Also the clinic's people, for the "Who" filter.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;
  if (!isAdmin(session)) {
    return refuseAccess(session, 'Only clinic administrators can read the audit log', 'audit-log');
  }

  try {
    const tz = await getTenantTimezone(tenantId);
    const now = new Date();
    const start = dayRangeOffsetInTz(-(INSIGHT_DAYS - 1), now, tz).start;
    const end = dayRangeInTz(now, tz).end;
    const [stats, people] = await Promise.all([auditInsights(tenantId, start, end, tz, KIND_ACTIONS.opened), clinicAccounts(tenantId)]);
    const { perDay: perDayRaw, perAction, failed, failedSignIns, openedBy: opened, oldest, aboutPatients, patientsOpened } = stats;

    const byKind = Object.fromEntries(AUDIT_KINDS.map((k) => [k, 0])) as Record<AuditKind, number>;
    let total = 0;
    let refused = 0;
    for (const row of perAction) {
      byKind[kindOf(row.action)] += row.n;
      total += row.n;
      if (row.action === 'access_denied') refused = row.n;
    }

    const dayMap = new Map(perDayRaw.map((d) => [d.date, d]));
    const perDay = Array.from({ length: INSIGHT_DAYS }, (_, i) => {
      const date = formatInTz(dayRangeOffsetInTz(i - (INSIGHT_DAYS - 1), now, tz).start, 'yyyy-MM-dd', tz);
      const d = dayMap.get(date);
      return { date, entries: d?.entries ?? 0, refused: d?.refused ?? 0 };
    });

    const names = new Map(people.map((p) => [p.id, p.name?.trim() || p.email || 'Unnamed account']));
    const data: AuditInsights = {
      tz,
      today: formatInTz(now, 'yyyy-MM-dd', tz),
      days: INSIGHT_DAYS,
      perDay,
      total,
      byKind,
      refused,
      failedSignIns,
      failed,
      aboutPatients,
      patientsOpened,
      openers: opened.length,
      openedBy: opened.slice(0, 5).map((o) => ({
        _id: String(o.userId),
        name: names.get(String(o.userId)) ?? 'Someone no longer on file',
        patients: o.patients,
      })),
      people: people.map((p) => ({
        _id: p.id,
        name: p.name?.trim() || p.email || 'Unnamed account',
        email: p.email ?? '',
        closed: p.status === 'inactive',
      })),
      oldest: oldest ? oldest.toISOString() : null,
    };
    return NextResponse.json({ success: true, data });
  } catch (error) {
    console.error('Error loading audit log insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the audit log figures' }, { status: 500 });
  }
}
