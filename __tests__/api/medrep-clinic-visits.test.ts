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
  resolveVisitProducts: vi.fn(),
}));
vi.mock('@/lib/data/rep-field', () => ({
  repHasOpenBooking: vi.fn(),
  insertRepVisit: vi.fn(),
  listRepVisits: vi.fn(),
  repVisitOutcomeGroups: vi.fn(),
  getRepVisitCurrent: vi.fn(),
  updateRepVisit: vi.fn(),
}));
vi.mock('@/lib/rep-visits', () => ({
  getClinicForReps: vi.fn(),
  repMayBook: vi.fn(),
  slotRemaining: vi.fn(),
  notifyClinicOfVisit: vi.fn(),
}));
vi.mock('@/lib/rep-billing', () => ({ repBookingAccess: vi.fn() }));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { loadRepProfileForVisits, resolveVisitProducts } from '@/app/api/medical-representatives/_lib/rep-visit-input';
import { getRepVisitCurrent, insertRepVisit, listRepVisits, repHasOpenBooking, updateRepVisit } from '@/lib/data/rep-field';
import { getClinicForReps, repMayBook, slotRemaining, notifyClinicOfVisit } from '@/lib/rep-visits';
import { repBookingAccess } from '@/lib/rep-billing';
import { GET as list, POST } from '@/app/api/medical-representatives/visits/route';
import { PUT } from '@/app/api/medical-representatives/visits/[id]/route';

const CLINIC = '507f1f77bcf86cd7994390cc';
const OWNER = { userId: '507f1f77bcf86cd7994390aa', tenantId: null };
const REP = '507f1f77bcf86cd7994390ee';
const BODY = { clinicId: CLINIC, purpose: 'New antihypertensive', date: '2026-11-03', time: '15:00' };

const post = (body: unknown) =>
  POST(new NextRequest('http://x/api/medical-representatives/visits', { method: 'POST', body: JSON.stringify(body) }));

describe('POST /api/medical-representatives/visits with a clinic', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    vi.mocked(resolveVisitProducts).mockResolvedValue(undefined);
    vi.mocked(loadRepProfileForVisits).mockResolvedValue({ _id: REP, firstName: 'Ana', lastName: 'Cruz', company: 'Acme Pharma' } as any);
    vi.mocked(getClinicForReps).mockResolvedValue({ id: CLINIC, name: 'Sunrise Clinic', location: 'Makati', timezone: 'Asia/Manila', settings: { slotMinutes: 15 } } as any);
    vi.mocked(repMayBook).mockReturnValue({ allowed: true, linked: true });
    vi.mocked(repBookingAccess).mockResolvedValue({ ok: true, via: 'free' });
    vi.mocked(slotRemaining).mockResolvedValue(2);
    vi.mocked(repHasOpenBooking).mockResolvedValue(false);
    vi.mocked(insertRepVisit).mockImplementation(async (_owner, doc: any) => ({ _id: 'v1', ...doc }));
  });

  it('creates a request with the clinic’s details and tells the clinic', async () => {
    const res = await post({ ...BODY, clinicName: 'ignored', status: 'completed' });
    expect(res.status).toBe(200);
    const [owner, doc] = vi.mocked(insertRepVisit).mock.calls[0];
    expect(owner).toBe(OWNER);
    expect(doc).toMatchObject({ clinicName: 'Sunrise Clinic', clinicLocation: 'Makati', status: 'requested', duration: 15, time: '15:00', clinicId: CLINIC, medicalRepresentativeId: REP });
    expect(notifyClinicOfVisit).toHaveBeenCalledWith(expect.anything(), 'requested', { name: 'Ana Cruz', company: 'Acme Pharma' });
  });

  it('402 without a subscription when booking is paid', async () => {
    vi.mocked(repBookingAccess).mockResolvedValue({ ok: false });
    const res = await post(BODY);
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe('SUBSCRIPTION_REQUIRED');
  });

  it('404 for a clinic the rep may not book', async () => {
    vi.mocked(repMayBook).mockReturnValue({ allowed: false, linked: false });
    expect((await post(BODY)).status).toBe(404);
  });

  it('refuses a time outside the clinic’s hours, a full slot and a second visit that day', async () => {
    vi.mocked(slotRemaining).mockResolvedValueOnce(null);
    expect(await (await post(BODY)).json()).toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    vi.mocked(slotRemaining).mockResolvedValueOnce(0);
    expect(await (await post(BODY)).json()).toMatchObject({ code: 'SLOT_FULL' });
    vi.mocked(repHasOpenBooking).mockResolvedValueOnce(true);
    expect(await (await post(BODY)).json()).toMatchObject({ code: 'DUPLICATE_REQUEST' });
    expect(repHasOpenBooking).toHaveBeenCalledWith(OWNER, CLINIC, new Date('2026-11-03T00:00:00.000Z'));
    expect(insertRepVisit).not.toHaveBeenCalled();
  });

  it('needs a plain YYYY-MM-DD date', async () => {
    expect((await post({ ...BODY, date: '2026-11-03T15:00:00Z' })).status).toBe(400);
  });
});

describe('GET /api/medical-representatives/visits', () => {
  const get = (q: string) => list(new NextRequest(`http://x/api/medical-representatives/visits?${q}`));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    vi.mocked(listRepVisits).mockResolvedValue({ data: [], total: 0 });
  });

  it('takes several statuses and lists soonest first with sort=asc', async () => {
    expect((await get('status=requested,scheduled&sort=asc')).status).toBe(200);
    const [, filters, sort] = vi.mocked(listRepVisits).mock.calls[0];
    expect(filters.statuses).toEqual(['requested', 'scheduled']);
    expect(sort).toBe('asc');
  });

  it('keeps newest first by default and refuses unknown statuses or sorts', async () => {
    await get('status=completed');
    const [, filters, sort] = vi.mocked(listRepVisits).mock.calls[0];
    expect(filters.statuses).toEqual(['completed']);
    expect(sort).toBe('desc');
    expect((await get('status=requested,bogus')).status).toBe(400);
    expect((await get('sort=sideways')).status).toBe(400);
  });
});

describe('PUT /api/medical-representatives/visits/[id] moving a booking', () => {
  const VISIT = '507f1f77bcf86cd7994390dd';
  const put = (body: unknown) =>
    PUT(new NextRequest(`http://x/api/medical-representatives/visits/${VISIT}`, { method: 'PUT', body: JSON.stringify(body) }), {
      params: Promise.resolve({ id: VISIT }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    vi.mocked(resolveVisitProducts).mockResolvedValue(undefined);
    vi.mocked(loadRepProfileForVisits).mockResolvedValue({ _id: REP, firstName: 'Ana', lastName: 'Cruz' } as any);
    vi.mocked(getClinicForReps).mockResolvedValue({ id: CLINIC, settings: { slotMinutes: 15 } } as any);
    vi.mocked(repMayBook).mockReturnValue({ allowed: true, linked: true });
    vi.mocked(slotRemaining).mockResolvedValue(1);
    vi.mocked(repHasOpenBooking).mockResolvedValue(false);
    vi.mocked(getRepVisitCurrent).mockResolvedValue({
      id: VISIT,
      clinicId: CLINIC,
      linkedClinicId: null,
      medicalRepresentativeId: REP,
      productIds: [],
      date: new Date('2026-11-03T00:00:00Z'),
      time: '15:00',
      status: 'scheduled',
      clinicName: 'Sunrise Clinic',
      purpose: 'x',
    });
    vi.mocked(updateRepVisit).mockResolvedValue({ _id: VISIT });
  });

  it('asks the clinic again and clears the old check-in', async () => {
    expect((await put({ date: '2026-11-04', time: '10:00' })).status).toBe(200);
    const [owner, id, change, status] = vi.mocked(updateRepVisit).mock.calls[0];
    expect([owner, id, status]).toEqual([OWNER, VISIT, 'scheduled']);
    expect(change.set).toMatchObject({ time: '10:00', status: 'requested', date: new Date('2026-11-04T00:00:00.000Z') });
    expect(change.unset).toEqual(expect.arrayContaining(['checkedInAt', 'checkedInBy', 'respondedAt', 'reminderSentAt']));
  });

  it('refuses a day that already has an open visit with the clinic', async () => {
    vi.mocked(repHasOpenBooking).mockResolvedValue(true);
    const res = await put({ date: '2026-11-04', time: '10:00' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('DUPLICATE_REQUEST');
    expect(repHasOpenBooking).toHaveBeenCalledWith(OWNER, CLINIC, new Date('2026-11-04T00:00:00.000Z'), VISIT);
    expect(updateRepVisit).not.toHaveBeenCalled();
  });

  it('refuses to move a booking with a clinic that no longer takes the rep', async () => {
    vi.mocked(repMayBook).mockReturnValue({ allowed: false, linked: false });
    const res = await put({ date: '2026-11-04', time: '10:00' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('SLOT_UNAVAILABLE');
  });
});
