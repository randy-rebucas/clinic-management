import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
}));
vi.mock('@/app/api/medical-representatives/_lib/rep-product-input', () => ({
  readProductInput: vi.fn(),
  VALID_PRODUCT_STATUSES: ['active', 'discontinued', 'inactive'],
}));
vi.mock('@/lib/data/rep-field', () => ({ listRepProducts: vi.fn(), productExpiryBuckets: vi.fn(), insertRepProduct: vi.fn() }));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { listRepProducts, productExpiryBuckets } from '@/lib/data/rep-field';
import { GET } from '@/app/api/medical-representatives/products/route';

const OWNER = { userId: '507f1f77bcf86cd7994390aa', tenantId: null };
const get = (qs: string) => GET(new NextRequest(`http://x/api/medical-representatives/products?${qs}`));
const day = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
const listCall = () => vi.mocked(listRepProducts).mock.calls[0];

describe('GET /api/medical-representatives/products', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-13T02:00:00.000Z')); // Fri 13 Nov, 10:00 Manila
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    vi.mocked(listRepProducts).mockResolvedValue({ data: [], total: 0 });
  });
  afterEach(() => vi.useRealTimers());

  it('keeps newest first by default, and sorts by name or expiry when asked', async () => {
    await get('');
    expect(listCall()[2]).toBe('newest');
    vi.mocked(listRepProducts).mockClear();
    await get('sort=name');
    expect(listCall()[2]).toBe('name');
    expect((await get('sort=price')).status).toBe(400);
  });

  it('expiring=1 lists active products through 30 days from today (expired included), soonest first', async () => {
    await get('expiring=1&status=inactive');
    const [owner, filters, sort] = listCall();
    expect(owner).toBe(OWNER);
    expect(filters.expiringBefore).toEqual(day('2026-12-14'));
    expect(sort).toBe('expiry');
  });

  it('passes the search text through as typed (the data layer matches it literally)', async () => {
    await get('search=amlo%20(5');
    expect(listCall()[1]).toMatchObject({ search: 'amlo (5' });
  });

  it('summary=1 counts the rep’s active products by days left, on Manila days', async () => {
    vi.mocked(productExpiryBuckets).mockResolvedValue({ expired: 1, soon: 2, later: 7 });
    const body = await (await get('summary=1&search=x&status=inactive')).json();
    expect(body.expiry).toEqual({ expired: 1, soon: 2, quarter: 0, half: 0, later: 7 });
    const [owner, buckets] = vi.mocked(productExpiryBuckets).mock.calls[0];
    expect(owner).toBe(OWNER);
    expect(buckets.map((b) => b.before)).toEqual([day('2026-11-13'), day('2026-12-14'), day('2027-02-12'), day('2027-05-13')]);
    expect(buckets.map((b) => b.key)).toEqual(['expired', 'soon', 'quarter', 'half']);
  });
});
