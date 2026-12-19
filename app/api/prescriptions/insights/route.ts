import { NextRequest, NextResponse } from 'next/server';
import { prescriptionInsights } from '@/lib/data/prescriptions';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeOffsetInTz, formatInTz } from '@/lib/tz';

/**
 * GET /api/prescriptions/insights[?mine=true]
 * Prescriptions by status (all time), issued per day over 30 days, and the medicines
 * prescribed most often in the last 90 days. Aggregations only.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'prescriptions', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const tz = await getTenantTimezone(tenantId);
    const now = new Date();
    const mine = request.nextUrl.searchParams.get('mine') === 'true';

    const from30 = dayRangeOffsetInTz(-29, now, tz).start;
    const from90 = dayRangeOffsetInTz(-89, now, tz).start;

    const insights = await prescriptionInsights(tenantId, { prescribedById: mine ? session.userId : undefined, from30, from90, tz });
    const perDay = insights.perDay;
    const days: { date: string; issued: number }[] = [];
    for (let i = 29; i >= 0; i--) {
      const key = formatInTz(dayRangeOffsetInTz(-i, now, tz).start, 'yyyy-MM-dd', tz);
      days.push({ date: key, issued: perDay.get(key) || 0 });
    }

    return NextResponse.json({
      success: true,
      data: {
        today: formatInTz(now, 'yyyy-MM-dd', tz),
        status: insights.status,
        days,
        medicines: insights.medicines,
      },
    });
  } catch (error) {
    console.error('Error building prescription insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load prescription insights' }, { status: 500 });
  }
}
