import { NextRequest, NextResponse } from 'next/server';
import { incomeFigures } from '@/lib/data/reports';
import { formatInTz } from '@/lib/tz';
import { openReport, dayKeys } from '../_lib/report-range';

/**
 * GET /api/reports/income?period=|startDate=&endDate=
 * Money in the window, on two clocks: collected = payments received in the window (whatever
 * invoice they paid), billed = invoices raised in the window. Refunded invoices count in neither;
 * they are reported apart.
 */
export async function GET(request: NextRequest) {
  const open = await openReport(request, 'income');
  if (open instanceof NextResponse) return open;
  const { tenantId, tz, start, end } = open;

  try {
    const f = await incomeFigures(tenantId, tz, start, end);
    const round = (v: number) => Math.round((v || 0) * 100) / 100;
    const map = (m: Map<string, number>) => Object.fromEntries([...m].map(([k, v]) => [k, round(v)]));

    return NextResponse.json({
      success: true,
      data: {
        range: { start: start.toISOString(), end: end.toISOString() },
        today: formatInTz(new Date(), 'yyyy-MM-dd', tz),
        collected: round(f.collected),
        payments: f.payments,
        billed: round(f.billed),
        invoices: f.invoices,
        stillOwed: round(f.stillOwed),
        discounts: round(f.discounts),
        tax: round(f.tax),
        professionalFees: round(f.professionalFees),
        refunded: { count: f.refunded.count, amount: round(f.refunded.amount) },
        days: dayKeys(start, end, tz).map((date) => ({ date, collected: round(f.collectedByDay.get(date) ?? 0), billed: round(f.billedByDay.get(date) ?? 0) })),
        byMethod: map(f.byMethod),
        byCategory: map(f.byCategory),
      },
    });
  } catch (error) {
    console.error('Error generating income report:', error);
    return NextResponse.json({ success: false, error: 'Failed to generate the income report' }, { status: 500 });
  }
}
