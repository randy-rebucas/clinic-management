import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/data/rep-field', () => ({ memberVisitStats: vi.fn() }));

import { memberVisitStats } from '@/lib/data/rep-field';
import { memberStats } from '@/lib/rep-team-stats';

const USER = '507f1f77bcf86cd7994390aa';
const day = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);

/** The bounds the stats were computed with. */
const bounds = () => vi.mocked(memberVisitStats).mock.calls[0][1];

describe('memberStats (team route counts)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(memberVisitStats).mockResolvedValue([
      { userId: USER, visitsThisMonth: 4, completedThisMonth: 2, upcoming: 1, pendingRequests: 1, lastVisitAt: day('2026-11-10') },
    ]);
  });

  it('uses Manila days: 1 Dec 06:00 in Manila is already December and today is 1 Dec', async () => {
    // 30 Nov 22:00 UTC = 1 Dec 06:00 in Manila.
    await memberStats([USER], new Date('2026-11-30T22:00:00.000Z'));
    expect(bounds()).toEqual({ today: day('2026-12-01'), monthStart: day('2026-12-01'), nextMonth: day('2027-01-01') });
  });

  it('counts from the Manila day (a request waits only from today on, like Home)', async () => {
    await memberStats([USER], new Date('2026-11-13T02:00:00.000Z'));
    expect(bounds().today).toEqual(day('2026-11-13'));
  });

  it('keys the result by user id without the userId field', async () => {
    const stats = await memberStats([USER]);
    expect(stats.get(USER)).toMatchObject({ visitsThisMonth: 4, pendingRequests: 1 });
    expect((stats.get(USER) as Record<string, unknown>)?.userId).toBeUndefined();
  });
});
