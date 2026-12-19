import { NextRequest, NextResponse } from 'next/server';
import { listClinicRepVisits, type ClinicVisitFilters } from '@/lib/data/rep-field';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { REP_VISIT_STATUSES, parseVisitDay } from '@/lib/rep-visit-rules';

/**
 * GET /api/rep-visits
 * Medical-rep visits booked with this clinic (admins). Query: status?, from? / to? (YYYY-MM-DD,
 * inclusive), page, limit (default 50, max 100). `counts` has the number in each status.
 */
export async function GET(request: NextRequest) {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    if (!isAdmin(ctx.session)) return refuseAccess(ctx.session, 'Admin access required', 'medical-representatives');

    const sp = request.nextUrl.searchParams;
    const page = Math.max(1, parseInt(sp.get('page') ?? '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(sp.get('limit') ?? '50', 10) || 50));

    const filters: ClinicVisitFilters = {};
    const status = sp.get('status');
    if (status) {
      if (!(REP_VISIT_STATUSES as readonly string[]).includes(status)) {
        return NextResponse.json({ success: false, error: 'Invalid status value.' }, { status: 400 });
      }
      filters.status = status as ClinicVisitFilters['status'];
    }
    for (const param of ['from', 'to'] as const) {
      const v = sp.get(param);
      if (!v) continue;
      const d = parseVisitDay(v);
      if (!d) return NextResponse.json({ success: false, error: `${param} must be YYYY-MM-DD.` }, { status: 400 });
      filters[param] = d;
    }

    // Requests first by soonest date, so the next decision is on top.
    const sort = status === 'requested' || status === 'scheduled' ? 'asc' : 'desc';
    const { data: visits, total, counts } = await listClinicRepVisits(ctx.tenantId, filters, sort, (page - 1) * limit, limit);

    return NextResponse.json({
      success: true,
      data: visits,
      counts: Object.fromEntries(REP_VISIT_STATUSES.map((s) => [s, counts[s] ?? 0])),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('Get clinic rep visits error:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch rep visits' }, { status: 500 });
  }
}
