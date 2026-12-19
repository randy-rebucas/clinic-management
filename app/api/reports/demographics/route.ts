import { NextRequest, NextResponse } from 'next/server';
import { formatInTz } from '@/lib/tz';
import { AGE_BANDS } from '@/lib/patient-age-bands';
import { openReport, dayKeys } from '../_lib/report-range';
import { demographicsReport } from '@/lib/data/patient-roster';

/**
 * GET /api/reports/demographics?period=|startDate=&endDate=
 * The clinic's patients: registrations in the window (per day), and as of now their ages, sex,
 * home cities, what is on file (conditions, allergies, PhilHealth) and discount eligibility
 * (senior by flag or by age 60+, PWD, membership). Aggregations only; no records leave the DB.
 */
export async function GET(request: NextRequest) {
  const open = await openReport(request, 'patients');
  if (open instanceof NextResponse) return open;
  const { tenantId, tz, start, end } = open;

  try {
    const now = new Date();
    const bornBy = (years: number) => new Date(now.getFullYear() - years, now.getMonth(), now.getDate(), 23, 59, 59, 999);
    // Windows ascend: oldest birth dates first, so bands run 66+ down to 0–12.
    const boundaries = [new Date(1800, 0, 1), ...[...AGE_BANDS].reverse().map((b) => new Date(bornBy(b.min).getTime() + 1))];

    const t = await demographicsReport(tenantId, { tz, start, end, ageBoundaries: boundaries, seniorBornBy: bornBy(60) });

    const reversed = [...AGE_BANDS].reverse();
    const ageMap = new Map<string, number>();
    t.ageWindows.forEach((n, i) => {
      const band = reversed[i];
      if (band && n > 0) ageMap.set(band.label, n);
    });
    const sex: Record<string, number> = {};
    for (const r of t.sex) {
      const k = ['male', 'female', 'other'].includes(r.sex) ? r.sex : 'unspecified';
      sex[k] = (sex[k] || 0) + r.n;
    }
    const perDay = new Map(t.days.map((r) => [r.key, r.n]));
    const days = dayKeys(start, end, tz).map((date) => ({ date, registered: perDay.get(date) ?? 0 }));

    return NextResponse.json({
      success: true,
      data: {
        range: { start: start.toISOString(), end: end.toISOString() },
        today: formatInTz(now, 'yyyy-MM-dd', tz),
        total: t.total,
        registered: days.reduce((s, d) => s + d.registered, 0),
        days,
        ages: AGE_BANDS.map((b) => ({ label: b.label, count: ageMap.get(b.label) ?? 0 })),
        sex,
        cities: t.cities.map((c) => ({ city: c.city, count: c.n })),
        onFile: { conditions: t.withConditions, allergies: t.withAllergies, philHealth: t.withPhilHealth },
        discounts: { senior: t.senior, pwd: t.pwd, membership: t.member },
      },
    });
  } catch (error) {
    console.error('Error generating patients report:', error);
    return NextResponse.json({ success: false, error: 'Failed to generate the patients report' }, { status: 500 });
  }
}
