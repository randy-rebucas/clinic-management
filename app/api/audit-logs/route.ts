import { NextRequest, NextResponse } from 'next/server';
import { AUDIT_COUNT_CAP, auditLogPage } from '@/lib/data/audit';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { buildAuditFilter, shapeAuditRows } from '@/lib/audit-log-query';

const MAX_LIMIT = 100;

/**
 * GET /api/audit-logs — clinic administrators only. One page of the clinic's audit entries,
 * newest first, each naming the person and the patient it concerns. Filters (kind, show,
 * resource, user, patient, resourceId, from, to, search) are read by `buildAuditFilter`, which
 * the CSV export shares.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  if (!isAdmin(session)) {
    return refuseAccess(session, 'Only clinic administrators can read the audit log', 'audit-log');
  }

  try {
    const params = request.nextUrl.searchParams;
    const tz = await getTenantTimezone(tenantId);
    const built = buildAuditFilter(params, tenantId, tz);
    if ('error' in built) return NextResponse.json({ success: false, error: built.error }, { status: 400 });

    const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(params.get('limit') || '50', 10) || 50));
    // Pages stop at the count cap, so no request skips past tens of thousands of rows.
    const lastPage = Math.ceil(AUDIT_COUNT_CAP / limit);
    const page = Math.min(lastPage, Math.max(1, parseInt(params.get('page') || '1', 10) || 1));

    const { rows: logs, total, capped } = await auditLogPage(built.where, (page - 1) * limit, limit);

    return NextResponse.json({
      success: true,
      data: await shapeAuditRows(logs, tenantId),
      tz,
      pagination: { total, capped, page, limit, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    console.error('Error fetching audit logs:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the audit log' }, { status: 500 });
  }
}
