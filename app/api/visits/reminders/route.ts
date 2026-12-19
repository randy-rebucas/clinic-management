import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeInTz, dayRangeOffsetInTz } from '@/lib/tz';
import { followUpsDue } from '@/lib/data/visits';

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { tenantId } = ctx;

  const permissionCheck = await requirePermission(ctx.session, 'visits', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const searchParams = request.nextUrl.searchParams;
    const daysAhead = Math.min(Math.max(parseInt(searchParams.get('daysAhead') || '7') || 7, 0), 90);

    const tz = await getTenantTimezone(tenantId);
    const { start } = dayRangeInTz(new Date(), tz);
    const { end } = dayRangeOffsetInTz(daysAhead, new Date(), tz);

    const visitsNeedingReminders = await followUpsDue(tenantId, start, end);

    return NextResponse.json({
      success: true,
      data: visitsNeedingReminders,
      count: visitsNeedingReminders.length,
    });
  } catch (error: any) {
    console.error('Error fetching reminders:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch reminders' },
      { status: 500 }
    );
  }
}
