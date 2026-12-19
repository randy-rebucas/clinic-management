import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
}));
vi.mock('@/lib/rep-visits', () => ({}));
vi.mock('@/lib/rep-billing', () => ({}));
vi.mock('@/app/api/medical-representatives/_lib/rep-visit-input', () => ({}));
vi.mock('@/lib/data/rep-field', () => ({ listRepVisits: vi.fn(), repVisitOutcomeGroups: vi.fn(), insertRepVisit: vi.fn(), repHasOpenBooking: vi.fn() }));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { listRepVisits, repVisitOutcomeGroups } from '@/lib/data/rep-field';
import { GET } from '@/app/api/medical-representatives/visits/route';

const OWNER = { userId: '507f1f77bcf86cd7994390aa', tenantId: null };
const get = (qs: string) => GET(new NextRequest(`http://x/api/medical-representatives/visits?${qs}`));
const listCall = () => vi.mocked(listRepVisits).mock.calls[0];

describe('GET /api/medical-representatives/visits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    // Friday 13 Nov 2026, 10:00 in Manila.
    vi.setSystemTime(new Date('2026-11-13T02:00:00.000Z'));
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    vi.mocked(listRepVisits).mockResolvedValue({ data: [], total: 0 });
  });
  afterEach(() => vi.useRealTimers());

  it('lists newest first by default, soonest first with sort=asc, and refuses an unknown sort', async () => {
    await get('');
    expect(listCall()[2]).toBe('desc');
    vi.mocked(listRepVisits).mockClear();
    await get('sort=asc&page=2&limit=10');
    expect(listCall().slice(2)).toEqual(['asc', 10, 10]);
    expect((await get('sort=up')).status).toBe(400);
  });

  it('passes statuses, clinic, own and date filters; refuses unknown statuses', async () => {
    await get('status=requested,scheduled&clinicId=507f1f77bcf86cd7994390a1&from=2026-11-01');
    expect(listCall()[1]).toEqual({ statuses: ['requested', 'scheduled'], clinicId: '507f1f77bcf86cd7994390a1', from: new Date('2026-11-01') });
    vi.mocked(listRepVisits).mockClear();
    await get('own=1');
    expect(listCall()[1]).toEqual({ own: true });
    expect((await get('status=lost')).status).toBe(400);
    expect((await get('clinicId=nope')).status).toBe(400);
  });

  it('sends no summary unless asked', async () => {
    const body = await (await get('status=completed')).json();
    expect(body).not.toHaveProperty('summary');
    expect(repVisitOutcomeGroups).not.toHaveBeenCalled();
  });

  it('summary=1 buckets outcomes, counting only past open visits', async () => {
    vi.mocked(repVisitOutcomeGroups).mockResolvedValue([
      { _id: { status: 'completed', past: true }, n: 5 },
      { _id: { status: 'completed', past: false }, n: 1 },
      { _id: { status: 'no-show', past: true }, n: 2 },
      { _id: { status: 'declined', past: true }, n: 1 },
      { _id: { status: 'cancelled', past: true }, n: 3 },
      { _id: { status: 'scheduled', past: true }, n: 2 },
      { _id: { status: 'requested', past: false }, n: 4 }, // today: not "never closed" yet
    ]);

    const body = await (await get('summary=1&status=completed&from=2026-11-01')).json();
    expect(body.summary).toEqual({ done: 6, notSeen: 3, cancelled: 3, open: 2 });

    const [owner, filters, today] = vi.mocked(repVisitOutcomeGroups).mock.calls[0];
    expect(owner).toBe(OWNER);
    // The data layer leaves the status out of the summary; the filters are the list's.
    expect(filters).toMatchObject({ statuses: ['completed'], from: new Date('2026-11-01') });
    expect(today).toEqual(new Date('2026-11-13T00:00:00.000Z'));
  });
});
