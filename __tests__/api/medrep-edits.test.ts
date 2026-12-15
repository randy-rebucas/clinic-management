import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
  repProfileFilter: vi.fn(),
}));
vi.mock('@/lib/data/rep-field', () => ({
  repProductExpiry: vi.fn(),
  updateRepProduct: vi.fn(),
  getRepProduct: vi.fn(),
  deleteRepProduct: vi.fn(),
  countOwnActiveProducts: vi.fn(),
  repProfileForVisits: vi.fn(),
}));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { resolveLinkedClinic, resolveVisitProducts } from '@/app/api/medical-representatives/_lib/rep-visit-input';
import { countOwnActiveProducts, repProductExpiry, updateRepProduct } from '@/lib/data/rep-field';
import { PUT } from '@/app/api/medical-representatives/products/[id]/route';

const USER = '507f1f77bcf86cd7994390aa';
const REP = { owner: { userId: USER, tenantId: null }, viaBearer: true } as any;
const PRODUCT = '507f1f77bcf86cd7994390ee';
const OTHER = '507f1f77bcf86cd7994390ef';

describe('PUT /api/medical-representatives/products/[id]', () => {
  const BODY = {
    name: 'Amlodipine',
    category: 'Cardio',
    manufacturer: 'Acme',
    description: 'Calcium channel blocker',
    packaging: 'Box of 30',
    expiryDate: '2027-03-31',
  };
  const put = (body: unknown) =>
    PUT(new NextRequest(`http://x/api/medical-representatives/products/${PRODUCT}`, { method: 'PUT', body: JSON.stringify(body) }), {
      params: Promise.resolve({ id: PRODUCT }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue(REP);
    vi.mocked(repProductExpiry).mockResolvedValue({ expiryDate: new Date('2027-03-31') });
    vi.mocked(updateRepProduct).mockResolvedValue({ _id: PRODUCT } as any);
  });

  it('clears an emptied strength and dosage instead of keeping the old value', async () => {
    expect((await put({ ...BODY, strength: '', dosage: '' })).status).toBe(200);
    const set = vi.mocked(updateRepProduct).mock.calls[0][2] as any;
    expect(set).toMatchObject({ strength: null, dosage: null });
  });

  it('sets them when given', async () => {
    await put({ ...BODY, strength: '5 mg', dosage: 'Once daily' });
    const set = vi.mocked(updateRepProduct).mock.calls[0][2] as any;
    expect(set).toMatchObject({ strength: '5 mg', dosage: 'Once daily' });
  });
});

describe('editing a visit keeps what it already had', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps a product that has since gone inactive, and checks only the added ones', async () => {
    vi.mocked(countOwnActiveProducts).mockResolvedValue(1);
    const ids = await resolveVisitProducts(REP, [PRODUCT, OTHER], [PRODUCT]);
    expect(ids).toEqual([PRODUCT, OTHER]);
    expect(vi.mocked(countOwnActiveProducts).mock.calls[0][1]).toEqual([OTHER]);
  });

  it('still refuses a newly added product that isn’t the rep’s active one', async () => {
    vi.mocked(countOwnActiveProducts).mockResolvedValue(0);
    expect(await resolveVisitProducts(REP, [PRODUCT, OTHER], [PRODUCT])).toBeInstanceOf(NextResponse);
  });

  it('leaves the current clinic link alone without checking access again', async () => {
    expect(await resolveLinkedClinic(REP, PRODUCT, PRODUCT)).toBeUndefined();
  });
});
