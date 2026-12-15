import { NextRequest, NextResponse } from 'next/server';
import { consultationFigures } from '@/lib/data/reports';
import { formatInTz } from '@/lib/tz';
import { openReport, dayKeys } from '../_lib/report-range';

/**
 * GET /api/reports/consultations?period=|startDate=&endDate=
 * Visits in the window (cancelled ones counted apart): per day, by visit type, by doctor and by
 * status.
 */
export async function GET(request: NextRequest) {
  const open = await openReport(request, 'consultations');
  if (open instanceof NextResponse) return open;
  const { tenantId, tz, start, end } = open;

  try {
    const f = await consultationFigures(tenantId, tz, start, end);
    const toMap = (m: Map<string, number>) => Object.fromEntries(m);
    const days = dayKeys(start, end, tz).map((date) => ({ date, visits: f.byDay.get(date) ?? 0 }));
    const byDoctor: Record<string, number> = {};
    for (const r of f.byProvider) {
      const name = r.providerId ? r.name || (r.name === '' ? 'Unnamed user' : 'Former staff') : 'No doctor recorded';
      byDoctor[name] = (byDoctor[name] || 0) + r.n;
    }

    return NextResponse.json({
      success: true,
      data: {
        range: { start: start.toISOString(), end: end.toISOString() },
        today: formatInTz(new Date(), 'yyyy-MM-dd', tz),
        total: days.reduce((s, d) => s + d.visits, 0),
        cancelled: f.cancelled,
        days,
        byType: toMap(f.byType),
        byStatus: toMap(f.byStatus),
        byDoctor,
      },
    });
  } catch (error) {
    console.error('Error generating consultations report:', error);
    return NextResponse.json({ success: false, error: 'Failed to generate the consultations report' }, { status: 500 });
  }
}
