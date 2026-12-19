import { NextResponse } from 'next/server';
import { invoiceInsights } from '@/lib/data/invoices';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeOffsetInTz, formatInTz } from '@/lib/tz';
import { AGING, agingRange } from '@/lib/invoices';

/**
 * GET /api/invoices/insights
 * What is still to collect (by days since billing), invoices by status (all time), and money
 * billed vs collected per day over 30 days. Aggregations only; refunded invoices are left out
 * of the money figures because their payments went back to the patient.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'invoices', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const tz = await getTenantTimezone(tenantId);
    const now = new Date();
    const from30 = dayRangeOffsetInTz(-29, now, tz).start;
    const buckets = AGING.map((a) => {
      const r = agingRange(a.key, now);
      return { key: a.key, upTo: r.$lte, after: r.$gt };
    });

    const figures = await invoiceInsights(tenantId, { buckets, from: from30, tz });

    const round = (v: number) => Math.round(v * 100) / 100;
    const aging = AGING.map((a) => ({ key: a.key, amount: round(figures.open.get(a.key)?.amount || 0), count: figures.open.get(a.key)?.n || 0 }));
    const billed = figures.billed;
    const collected = figures.collected;

    const days: { date: string; billed: number; collected: number }[] = [];
    for (let i = 29; i >= 0; i--) {
      const key = formatInTz(dayRangeOffsetInTz(-i, now, tz).start, 'yyyy-MM-dd', tz);
      days.push({ date: key, billed: round(billed.get(key) || 0), collected: round(collected.get(key) || 0) });
    }

    return NextResponse.json({
      success: true,
      data: {
        today: formatInTz(now, 'yyyy-MM-dd', tz),
        open: {
          amount: round(aging.reduce((s, a) => s + a.amount, 0)),
          count: aging.reduce((s, a) => s + a.count, 0),
        },
        aging,
        status: figures.status,
        days,
      },
    });
  } catch (error) {
    console.error('Error building invoice insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load billing figures' }, { status: 500 });
  }
}
