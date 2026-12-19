import { NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { formatInTz, inTz } from '@/lib/tz';
import { subMonths, startOfMonth } from 'date-fns';
import { AGE_BANDS } from '@/lib/patient-age-bands';
import { patientInsights } from '@/lib/data/patient-roster';

/**
 * Clinic-wide patient roster insights for the patients page: registrations by month,
 * age bands, sex split, and the tags in use. Aggregation only; no records leave the DB.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'patients', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const tz = await getTenantTimezone(tenantId);
    const now = new Date();

    // Twelve clinic-local months ending with the current one.
    const firstMonth = new Date(startOfMonth(subMonths(inTz(now, tz), 11)).getTime());
    const monthKeys: string[] = [];
    for (let i = 11; i >= 0; i--) {
      monthKeys.push(formatInTz(subMonths(inTz(now, tz), i), 'yyyy-MM', tz));
    }

    // A birth date on or before this boundary means "at least N years old today".
    const bornBy = (years: number) => new Date(now.getFullYear() - years, now.getMonth(), now.getDate(), 23, 59, 59, 999);
    // Windows ascend: oldest birth dates first, so window i is band reversedBands[i] (66+ down to 0–12).
    const boundaries = [new Date(1800, 0, 1), ...[...AGE_BANDS].reverse().map((b) => new Date(bornBy(b.min).getTime() + 1))];

    const raw = await patientInsights(tenantId, { tz, firstMonth, ageBoundaries: boundaries });

    const monthMap = new Map(raw.months.map((m) => [m.key, m.n]));
    const reversedBands = [...AGE_BANDS].reverse();
    const ageMap = new Map<string, number>();
    raw.ageWindows.forEach((n, i) => {
      const band = reversedBands[i];
      if (band && n > 0) ageMap.set(band.label, n);
    });

    const sexMap: Record<string, number> = {};
    for (const row of raw.sex) {
      const key = ['male', 'female', 'other'].includes(row.sex) ? row.sex : 'unspecified';
      sexMap[key] = (sexMap[key] || 0) + row.n;
    }

    const total = raw.total;
    const currentMonth = monthKeys[monthKeys.length - 1];

    return NextResponse.json({
      success: true,
      data: {
        total,
        active: raw.active,
        newThisMonth: monthMap.get(currentMonth) ?? 0,
        months: monthKeys.map((month) => ({ month, registered: monthMap.get(month) ?? 0 })),
        ageBands: AGE_BANDS.map((b) => ({ ...b, count: ageMap.get(b.label) ?? 0 })),
        sex: sexMap,
        tags: raw.tags.map((t) => ({ tag: t.tag, count: t.n })),
      },
    });
  } catch (error) {
    console.error('Error building patient insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load patient insights' }, { status: 500 });
  }
}
