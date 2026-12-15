import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
  repOwner: vi.fn((rep: any) => rep.owner),
}));
vi.mock('@/lib/data/rep-field', () => ({ repDashboardProfile: vi.fn(), repDashboardFigures: vi.fn() }));
vi.mock('@/lib/data/support', () => ({ openSupportRequestCount: vi.fn() }));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { repDashboardFigures, repDashboardProfile } from '@/lib/data/rep-field';
import { openSupportRequestCount } from '@/lib/data/support';
import { GET } from '@/app/api/medical-representatives/dashboard/route';

const OWNER = { userId: '507f1f77bcf86cd7994390aa', tenantId: null };
const day = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
const COUNTS = { totalVisits: 9, visitsThisMonth: 4, completedThisMonth: 2, upcomingVisits: 1, pendingRequests: 1, activeProducts: 5, expiringProducts: 2 };
const figures = (trend: { _id: Date; completed: number; open: number }[]) =>
  vi.mocked(repDashboardFigures).mockResolvedValue({ counts: COUNTS, nextVisits: [], todayVisits: [], trend } as any);

describe('GET /api/medical-representatives/dashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Friday 13 Nov 2026, 10:00 in Manila: this week starts Monday 9 Nov.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-13T02:00:00.000Z'));
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    vi.mocked(repDashboardProfile).mockResolvedValue({ _id: 'r1', firstName: 'Ana' });
    vi.mocked(openSupportRequestCount).mockResolvedValue(3);
  });
  afterEach(() => vi.useRealTimers());

  it('returns eight Monday weeks, oldest first, with each day counted in its own week', async () => {
    figures([
      { _id: day('2026-09-21'), completed: 1, open: 0 }, // Monday of the first week
      { _id: day('2026-09-27'), completed: 2, open: 1 }, // its Sunday
      { _id: day('2026-11-08'), completed: 1, open: 0 }, // Sunday before this week
      { _id: day('2026-11-09'), completed: 3, open: 0 }, // this Monday
      { _id: day('2026-11-15'), completed: 0, open: 2 }, // this Sunday
    ]);

    const { data } = await (await GET(new NextRequest('http://x/api/medical-representatives/dashboard'))).json();

    expect(data.weeklyVisits.map((w: any) => w.week)).toEqual([
      '2026-09-21',
      '2026-09-28',
      '2026-10-05',
      '2026-10-12',
      '2026-10-19',
      '2026-10-26',
      '2026-11-02',
      '2026-11-09',
    ]);
    expect(data.weeklyVisits[0]).toMatchObject({ completed: 3, open: 1 });
    expect(data.weeklyVisits[6]).toMatchObject({ completed: 1, open: 0 });
    expect(data.weeklyVisits[7]).toMatchObject({ completed: 3, open: 2 });
    expect(data.stats).toEqual({ ...COUNTS, openSupportRequests: 3 });

    const [owner, bounds, todayLimit] = vi.mocked(repDashboardFigures).mock.calls[0];
    expect(owner).toBe(OWNER);
    expect(bounds).toEqual({
      todayStart: day('2026-11-13'),
      monthStart: day('2026-11-01'),
      nextMonthStart: day('2026-12-01'),
      trendStart: day('2026-09-21'),
      trendEnd: day('2026-11-16'),
      expiryBefore: day('2026-12-14'),
    });
    expect(todayLimit).toBe(20);
  });

  it('sends zeros for weeks with no visits', async () => {
    figures([]);
    const { data } = await (await GET(new NextRequest('http://x/api/medical-representatives/dashboard'))).json();
    expect(data.weeklyVisits).toHaveLength(8);
    expect(data.weeklyVisits.every((w: any) => w.completed === 0 && w.open === 0)).toBe(true);
  });

  it('404 without a rep profile', async () => {
    figures([]);
    vi.mocked(repDashboardProfile).mockResolvedValue(null);
    expect((await GET(new NextRequest('http://x/api/medical-representatives/dashboard'))).status).toBe(404);
  });
});
