import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
}));
vi.mock('@/lib/data/rep-field', () => ({ visitDeliveryStatuses: vi.fn(), deleteRepVisit: vi.fn() }));
vi.mock('@/lib/rep-visits', () => ({
  getClinicForReps: vi.fn(),
  repMayBook: vi.fn(),
  slotRemaining: vi.fn(),
  notifyClinicOfVisit: vi.fn(),
}));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { deleteRepVisit, visitDeliveryStatuses } from '@/lib/data/rep-field';
import { DELETE } from '@/app/api/medical-representatives/visits/[id]/route';

const OWNER = { userId: '507f1f77bcf86cd7994390aa', tenantId: null };
const VISIT = '507f1f77bcf86cd7994390dd';
const del = () => DELETE(new NextRequest(`http://x/api/medical-representatives/visits/${VISIT}`, { method: 'DELETE' }), { params: Promise.resolve({ id: VISIT }) });

describe('DELETE /api/medical-representatives/visits/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    vi.mocked(deleteRepVisit).mockResolvedValue('deleted');
    vi.mocked(visitDeliveryStatuses).mockResolvedValue([]);
  });

  it('deletes a visit with no deliveries', async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(visitDeliveryStatuses).toHaveBeenCalledWith(OWNER, VISIT);
    expect(deleteRepVisit).toHaveBeenCalledWith(OWNER, VISIT);
  });

  it('409 HAS_DELIVERIES while a delivery is pending, and deletes nothing', async () => {
    vi.mocked(visitDeliveryStatuses).mockResolvedValue(['received', 'pending']);
    const res = await del();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, code: 'HAS_DELIVERIES', error: 'This visit has deliveries. Cancel them first.' });
    expect(deleteRepVisit).not.toHaveBeenCalled();
  });

  it('409 HAS_DELIVERIES for answered or cancelled deliveries too: they are the clinic’s record', async () => {
    vi.mocked(visitDeliveryStatuses).mockResolvedValue(['cancelled']);
    const res = await del();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, code: 'HAS_DELIVERIES' });
    expect(body.error).toMatch(/can’t be deleted/);
    expect(deleteRepVisit).not.toHaveBeenCalled();
  });

  it('409 VISIT_ACTIVE for a visit still open with a clinic, 404 for one that isn’t the rep’s', async () => {
    vi.mocked(deleteRepVisit).mockResolvedValue('active');
    expect(await (await del()).json()).toMatchObject({ code: 'VISIT_ACTIVE' });
    vi.mocked(deleteRepVisit).mockResolvedValue('missing');
    expect((await del()).status).toBe(404);
  });
});
