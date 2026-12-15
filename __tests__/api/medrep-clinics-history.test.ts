import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
}));
vi.mock('@/lib/data/settings', () => ({ listRepBookableSettings: vi.fn() }));
vi.mock('@/lib/data/rep-field', () => ({
  repTenantIdsOf: vi.fn(),
  activeClinicsPage: vi.fn(),
  clinicVisitHistory: vi.fn(),
  pendingAccessClinicIds: vi.fn(),
}));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { listRepBookableSettings } from '@/lib/data/settings';
import { activeClinicsPage, clinicVisitHistory, pendingAccessClinicIds, repTenantIdsOf } from '@/lib/data/rep-field';
import { GET } from '@/app/api/medical-representatives/clinics/route';

const OWNER = { userId: '507f1f77bcf86cd7994390aa', tenantId: null };
const A = '507f1f77bcf86cd7994390a1';
const B = '507f1f77bcf86cd7994390b2';
const history = (rows: [string, { lastDone: string | null; nextOpen: string | null; nextBooked: string | null }][]) =>
  vi.mocked(clinicVisitHistory).mockResolvedValue(new Map(rows));

describe('GET /api/medical-representatives/clinics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-13T02:00:00.000Z')); // Fri 13 Nov, 10:00 Manila
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    vi.mocked(repTenantIdsOf).mockResolvedValue([A]);
    vi.mocked(listRepBookableSettings).mockResolvedValue([
      { tenantId: A, clinicAddress: null, repVisitSettings: { enabled: true } },
      { tenantId: B, clinicAddress: null, repVisitSettings: { enabled: true, openToAllReps: true } },
    ]);
    vi.mocked(activeClinicsPage).mockResolvedValue({
      rows: [
        { id: A, name: 'Alpha Clinic', displayName: null, address: { city: 'Cebu' } },
        { id: B, name: 'Beta Clinic', displayName: null, address: null },
      ],
      total: 2,
    });
    vi.mocked(pendingAccessClinicIds).mockResolvedValue(new Set());
  });
  afterEach(() => vi.useRealTimers());

  it('adds lastVisit and nextVisit per clinic, null where the rep has none', async () => {
    history([[A, { lastDone: '2026-10-02', nextOpen: '2026-11-18 09:30', nextBooked: null }]]);
    const { data } = await (await GET(new NextRequest('http://x/api/medical-representatives/clinics'))).json();
    expect(data[0]).toMatchObject({ name: 'Alpha Clinic', city: 'Cebu', linked: true, access: 'linked', lastVisit: '2026-10-02', nextVisit: { date: '2026-11-18', time: '09:30' } });
    expect(data[1]).toMatchObject({ name: 'Beta Clinic', access: 'open', lastVisit: null, nextVisit: null, nextBooking: null });
  });

  it('asks for the rep’s history with the listed clinics from today (Manila)', async () => {
    history([]);
    await GET(new NextRequest('http://x/api/medical-representatives/clinics'));
    const [owner, ids, today] = vi.mocked(clinicVisitHistory).mock.calls[0];
    expect(owner).toBe(OWNER);
    expect(ids).toEqual([A, B]);
    expect(today).toEqual(new Date('2026-11-13T00:00:00.000Z'));
  });

  it('adds nextBooking from bookings only, so a linked log entry doesn’t look like a duplicate booking', async () => {
    history([
      [A, { lastDone: null, nextOpen: '2026-11-14 08:00', nextBooked: '2026-11-18 09:30' }],
      [B, { lastDone: null, nextOpen: '2026-11-15 10:00', nextBooked: null }],
    ]);
    const { data } = await (await GET(new NextRequest('http://x/api/medical-representatives/clinics'))).json();
    expect(data[0]).toMatchObject({ nextVisit: { date: '2026-11-14', time: '08:00' }, nextBooking: { date: '2026-11-18', time: '09:30' } });
    expect(data[1]).toMatchObject({ nextVisit: { date: '2026-11-15', time: '10:00' }, nextBooking: null });
  });

  it('scope=all marks clinics with a pending request', async () => {
    history([]);
    vi.mocked(listRepBookableSettings).mockResolvedValue([{ tenantId: B, clinicAddress: null, repVisitSettings: { enabled: true } }]);
    vi.mocked(activeClinicsPage).mockResolvedValue({ rows: [{ id: B, name: 'Beta Clinic', displayName: null, address: null }], total: 1 });
    vi.mocked(pendingAccessClinicIds).mockResolvedValue(new Set([B]));
    const { data } = await (await GET(new NextRequest('http://x/api/medical-representatives/clinics?scope=all'))).json();
    expect(data[0]).toMatchObject({ access: 'requested', canBook: false, hours: [] });
    expect(pendingAccessClinicIds).toHaveBeenCalledWith(OWNER.userId, [B]);
  });

  it('skips the history query when no clinic matches', async () => {
    vi.mocked(activeClinicsPage).mockResolvedValue({ rows: [], total: 0 });
    await GET(new NextRequest('http://x/api/medical-representatives/clinics?search=zzz'));
    expect(clinicVisitHistory).not.toHaveBeenCalled();
  });
});
