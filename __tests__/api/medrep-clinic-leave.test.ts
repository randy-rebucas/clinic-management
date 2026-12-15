import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
}));
vi.mock('@/app/api/medical-representatives/_lib/rep-visit-input', async (orig) => ({
  ...(await orig<typeof import('@/app/api/medical-representatives/_lib/rep-visit-input')>()),
  loadRepProfileForVisits: vi.fn(),
}));
vi.mock('@/lib/rep-visits', () => ({ getClinicForReps: vi.fn() }));
vi.mock('@/lib/rep-access', () => ({ notifyClinicRepLeft: vi.fn() }));
vi.mock('@/lib/data/rep-field', () => ({ countOpenBookingsFrom: vi.fn(), removeRepClinic: vi.fn(), countOwnActiveProducts: vi.fn(), repProfileForVisits: vi.fn() }));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { loadRepProfileForVisits } from '@/app/api/medical-representatives/_lib/rep-visit-input';
import { getClinicForReps } from '@/lib/rep-visits';
import { notifyClinicRepLeft } from '@/lib/rep-access';
import { countOpenBookingsFrom, removeRepClinic } from '@/lib/data/rep-field';
import { DELETE as leave } from '@/app/api/medical-representatives/clinics/[id]/route';

const OWNER = { userId: '507f1f77bcf86cd7994390aa', tenantId: null };
const CLINIC = '507f1f77bcf86cd7994390cc';
const REP = '507f1f77bcf86cd7994390bb';
const call = () => leave(new NextRequest('http://x', { method: 'DELETE' }), { params: Promise.resolve({ id: CLINIC }) });

describe('DELETE /api/medical-representatives/clinics/[id] (rep leaves)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    vi.mocked(loadRepProfileForVisits).mockResolvedValue({ _id: REP, firstName: 'Ana', lastName: 'Cruz', company: 'Acme Pharma', tenantIds: [CLINIC] });
    vi.mocked(getClinicForReps).mockResolvedValue({ id: CLINIC, settings: { enabled: true, openToAllReps: false } } as any);
    vi.mocked(countOpenBookingsFrom).mockResolvedValue(0);
  });

  it('takes the clinic off the rep’s list only and tells the clinic', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(removeRepClinic).toHaveBeenCalledWith(REP, CLINIC);
    expect(notifyClinicRepLeft).toHaveBeenCalledWith(CLINIC, { name: 'Ana Cruz', company: 'Acme Pharma' });
    expect((await res.json()).data.canBook).toBe(false);
  });

  it('won’t strand upcoming visits at a clinic that takes only its own reps', async () => {
    vi.mocked(countOpenBookingsFrom).mockResolvedValueOnce(2);
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'ACTIVE_VISITS', count: 2 });
    expect(removeRepClinic).not.toHaveBeenCalled();
  });

  it('an open clinic can be left with visits, and stays bookable', async () => {
    vi.mocked(getClinicForReps).mockResolvedValueOnce({ id: CLINIC, settings: { enabled: true, openToAllReps: true } } as any);
    const res = await call();
    expect((await res.json()).data.canBook).toBe(true);
    expect(countOpenBookingsFrom).not.toHaveBeenCalled();
  });

  it('counts upcoming visits from today in Manila, not the UTC day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 07:30 on 14 Nov in Manila is still 13 Nov in UTC: a visit on the 13th is past already.
    vi.setSystemTime(new Date('2026-11-13T23:30:00.000Z'));
    try {
      await call();
    } finally {
      vi.useRealTimers();
    }
    expect(countOpenBookingsFrom).toHaveBeenCalledWith(OWNER, CLINIC, new Date('2026-11-14T00:00:00.000Z'));
  });

  it('404 when not on the clinic’s list', async () => {
    vi.mocked(loadRepProfileForVisits).mockResolvedValueOnce({ _id: REP, firstName: 'A', lastName: 'C', tenantIds: [] });
    expect((await call()).status).toBe(404);
  });
});
