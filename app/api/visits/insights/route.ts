import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeOffsetInTz, formatInTz } from '@/lib/tz';
import { visitInsights } from '@/lib/data/visits';

/**
 * GET /api/visits/insights[?mine=true]
 * The visits list at a glance: notes by status (all time), visits per day over the last
 * 30 days, and the most common diagnoses of the last 90 days. Aggregations only.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'visits', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const tz = await getTenantTimezone(tenantId);
    const now = new Date();
    const providerId = request.nextUrl.searchParams.get('mine') === 'true' ? session.userId : undefined;

    const from30 = dayRangeOffsetInTz(-29, now, tz).start;
    const from90 = dayRangeOffsetInTz(-89, now, tz).start;

    const { status, perDay, diagnoses } = await visitInsights(tenantId, { providerId, tz, from30, from90 });

    const days: { date: string; visits: number }[] = [];
    for (let i = 29; i >= 0; i--) {
      const key = formatInTz(dayRangeOffsetInTz(-i, now, tz).start, 'yyyy-MM-dd', tz);
      days.push({ date: key, visits: perDay.get(key) || 0 });
    }

    return NextResponse.json({
      success: true,
      data: {
        today: formatInTz(now, 'yyyy-MM-dd', tz),
        status,
        days,
        diagnoses,
      },
    });
  } catch (error) {
    console.error('Error building visit insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load visit insights' }, { status: 500 });
  }
}
