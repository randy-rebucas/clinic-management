import { NextRequest, NextResponse } from 'next/server';
import { REP_ACCESS_STATUSES } from '@/lib/db/schema/reps';
import { listAccessRequests } from '@/lib/data/reps';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';

/**
 * GET /api/rep-access-requests
 * Reps asking to be added to this clinic's representatives (admins). Query: status? (default
 * pending), page, limit (default 50, max 100). Each carries the rep's public profile; `counts`
 * has the number in each status.
 */
export async function GET(request: NextRequest) {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    if (!isAdmin(ctx.session)) return refuseAccess(ctx.session, 'Admin access required', 'medical-representatives');

    const sp = request.nextUrl.searchParams;
    const page = Math.max(1, parseInt(sp.get('page') ?? '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(sp.get('limit') ?? '50', 10) || 50));
    const status = sp.get('status') ?? 'pending';
    if (!(REP_ACCESS_STATUSES as readonly string[]).includes(status)) {
      return NextResponse.json({ success: false, error: 'Invalid status value.' }, { status: 400 });
    }

    const { requests, total, counts } = await listAccessRequests(ctx.tenantId, status as (typeof REP_ACCESS_STATUSES)[number], {
      skip: (page - 1) * limit,
      limit,
    });

    return NextResponse.json({
      success: true,
      data: requests,
      counts: Object.fromEntries(REP_ACCESS_STATUSES.map((s) => [s, counts[s] ?? 0])),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('Get rep access requests error:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch requests' }, { status: 500 });
  }
}
