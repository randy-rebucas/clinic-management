import { NextRequest, NextResponse } from 'next/server';
import { labInsights } from '@/lib/data/lab-results';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { WAIT_BUCKETS } from '@/lib/lab-results';

/**
 * GET /api/lab-results/insights[?mine=true]
 * What needs a clinician: results in but not reviewed (and how many are abnormal), orders
 * still out by how long they've waited, the tests ordered most, and typical turnaround.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'lab-results', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const { status, abnormalToReview, waiting: waitMap, tests, hours } = await labInsights(tenantId, {
      orderedById: request.nextUrl.searchParams.get('mine') === 'true' ? session.userId : undefined,
      now: new Date(),
      buckets: WAIT_BUCKETS.map((b) => ({ key: b.key, max: b.max })),
    });

    const medianHours = hours.length ? (hours.length % 2 ? hours[(hours.length - 1) / 2] : (hours[hours.length / 2 - 1] + hours[hours.length / 2]) / 2) : null;

    return NextResponse.json({
      success: true,
      data: {
        status,
        abnormalToReview,
        waiting: WAIT_BUCKETS.map((b) => ({ key: b.key, label: b.label, short: b.short, count: waitMap.get(b.key) || 0 })),
        tests,
        turnaround: { medianHours: medianHours === null ? null : Math.round(medianHours * 10) / 10, results: hours.length },
      },
    });
  } catch (error) {
    console.error('Error building lab insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load lab insights' }, { status: 500 });
  }
}
