import { NextResponse } from 'next/server';
import { membershipInsights } from '@/lib/data/memberships';
import { getPermissionChecker, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { membershipPermissions } from '@/lib/membership-access';

const POINTS_WINDOW_DAYS = 30;

/**
 * GET /api/memberships/insights
 *
 * What the memberships page opens with, clinic-wide in one aggregation: members in date by tier,
 * renewals coming due (and memberships that have lapsed), and the points the programme owes:
 * the balance members hold, and what was added and used in the last 30 days.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  if (!membershipPermissions(await getPermissionChecker(session)).canRead) return refuseAccess(session, 'Cannot read memberships', 'memberships');

  try {
    const f = await membershipInsights(tenantId, new Date(), POINTS_WINDOW_DAYS);

    const byTier = Object.fromEntries(f.byTier.map((r) => [r.tier, r.count]));
    const held = f.byTier.reduce((s, r) => s + (r.points || 0), 0);
    const byStatus = Object.fromEntries(f.byStatus.map((r) => [r.status, r.count]));
    const recent = Object.fromEntries(f.recent.map((r) => [r.type, { points: r.points, entries: r.entries }]));
    const named = (x: { id: string; patientId: string }) => ({ _id: x.id, name: f.nameOf(x.patientId) });

    return NextResponse.json({
      success: true,
      data: {
        inDate: Object.values(byTier).reduce((s: number, n) => s + (n as number), 0),
        byTier,
        byStatus,
        due: {
          count: f.dueCount,
          next: f.dueNext.map((x) => ({ ...named(x), tier: x.tier, expiryDate: x.expiryDate })),
        },
        lapsedRecently: f.lapsed,
        joinedRecently: f.joined,
        points: {
          held,
          windowDays: POINTS_WINDOW_DAYS,
          earned: recent.earn?.points ?? 0,
          used: recent.redeem?.points ?? 0,
          corrections: recent.adjustment?.entries ?? 0,
          top: f.top.map((x) => ({ ...named(x), points: x.points, tier: x.tier })),
        },
      },
    });
  } catch (error) {
    console.error('Error building membership insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the membership figures' }, { status: 500 });
  }
}
