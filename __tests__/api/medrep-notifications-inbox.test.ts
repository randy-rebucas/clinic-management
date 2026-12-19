import { describe, it, expect, beforeEach, vi } from 'vitest';
import { newId } from '@/lib/db/ids';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/notifications', () => ({
  listOwnNotifications: vi.fn(),
  countOwnNotifications: vi.fn(),
  markOwnNotificationsRead: vi.fn(),
}));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
}));

import { countOwnNotifications, listOwnNotifications, markOwnNotificationsRead } from '@/lib/data/notifications';
import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { GET } from '@/app/api/medical-representatives/notifications/inbox/route';
import { POST as markRead } from '@/app/api/medical-representatives/notifications/inbox/read/route';

const USER = String('507f1f77bcf86cd799439044');
const N1 = '507f1f77bcf86cd7994390e1';
const N2 = '507f1f77bcf86cd7994390e2';
const N3 = '507f1f77bcf86cd7994390e3';
const CREATED = new Date('2026-11-13T08:00:00Z');

const rows = (list: unknown[]) => vi.mocked(listOwnNotifications).mockResolvedValue(list as any);

/** The unread count when asked for read:false, else the total. */
function counts(total: number, unread: number) {
  vi.mocked(countOwnNotifications).mockImplementation(async (_owner, opts) => (opts?.read === false ? unread : total));
}

const list = (qs = '') => GET(new NextRequest(`http://x/api/medical-representatives/notifications/inbox${qs}`));
const post = (body: unknown) =>
  markRead(
    new NextRequest('http://x/api/medical-representatives/notifications/inbox/read', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireRepSession).mockResolvedValue({ owner: { userId: String(USER), tenantId: null } } as any);
});

describe('GET /api/medical-representatives/notifications/inbox', () => {
  it('lists the caller’s notifications newest first with kind/screen/entity from metadata', async () => {
    rows([
      { id: N1, type: 'visit', title: 'Visit approved', message: 'Sunrise approved…', metadata: { kind: 'visit', screen: 'visits', id: 'v1' }, read: false, createdAt: CREATED },
      { id: N2, type: 'support', title: 'Support replied', message: 'Fixed.', metadata: { supportRequestId: 's1', batchId: 'b' }, read: true, createdAt: CREATED },
      { id: N3, type: 'system', title: 'Old', message: 'Legacy', metadata: null, read: false, createdAt: CREATED },
    ]);
    counts(3, 2);

    const res = await list();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      success: true,
      data: [
        { id: N1, kind: 'visit', title: 'Visit approved', message: 'Sunrise approved…', screen: 'visits', entityId: 'v1', read: false, createdAt: CREATED.toISOString() },
        // older records without metadata: support → support/support, else system with no screen
        { id: N2, kind: 'support', title: 'Support replied', message: 'Fixed.', screen: 'support', entityId: 's1', read: true, createdAt: CREATED.toISOString() },
        { id: N3, kind: 'system', title: 'Old', message: 'Legacy', screen: null, entityId: null, read: false, createdAt: CREATED.toISOString() },
      ],
      pagination: { total: 3, page: 1, limit: 20, totalPages: 1 },
      unreadCount: 2,
    });
    expect(listOwnNotifications).toHaveBeenCalledWith({ userId: String(USER) }, { limit: 20, offset: 0 });
  });

  it('scopes every query to the caller, in any clinic', async () => {
    rows([]);
    counts(0, 0);
    await list();
    // No tenantId key: the rep inbox spans clinics (expired ones are left out by the data layer).
    expect(vi.mocked(listOwnNotifications).mock.calls[0][0]).toEqual({ userId: String(USER) });
    for (const [owner] of vi.mocked(countOwnNotifications).mock.calls) expect(owner).toEqual({ userId: String(USER) });
    expect(vi.mocked(countOwnNotifications).mock.calls.some(([, opts]) => opts?.read === false)).toBe(true);
  });

  it('pages with a default of 20 and a cap of 50', async () => {
    rows([]);
    counts(120, 0);
    const body = await (await list('?page=3&limit=500')).json();
    expect(vi.mocked(listOwnNotifications).mock.calls[0][1]).toEqual({ limit: 50, offset: 100 });
    expect(body.pagination).toEqual({ total: 120, page: 3, limit: 50, totalPages: 3 });

    vi.mocked(listOwnNotifications).mockClear();
    await list('?page=abc&limit=-4');
    expect(vi.mocked(listOwnNotifications).mock.calls[0][1]).toEqual({ limit: 1, offset: 0 });
  });
});

describe('POST /api/medical-representatives/notifications/inbox/read', () => {
  beforeEach(() => {
    vi.mocked(markOwnNotificationsRead).mockResolvedValue(1);
    counts(10, 4);
  });

  it('marks the caller’s own notifications read by id and returns the unread count', async () => {
    const res = await post({ ids: [N1, N2, N1] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { unreadCount: 4 } });
    const [owner, only] = vi.mocked(markOwnNotificationsRead).mock.calls[0];
    expect(owner).toEqual({ userId: String(USER) });
    expect(only).toEqual({ ids: [N1, N2, N1] });
    expect(vi.mocked(countOwnNotifications).mock.calls[0]).toEqual([{ userId: String(USER) }, { read: false }]);
  });

  it('marks all of the caller’s notifications read', async () => {
    const res = await post({ all: true });
    expect(res.status).toBe(200);
    expect(vi.mocked(markOwnNotificationsRead).mock.calls[0]).toEqual([{ userId: String(USER) }, {}]);
  });

  it.each([
    ['no body', 'not json'],
    ['empty object', {}],
    ['all false', { all: false }],
    ['empty ids', { ids: [] }],
    ['bad id', { ids: ['nope'] }],
    ['too many ids', { ids: Array.from({ length: 101 }, () => String(newId())) }],
    ['both', { ids: [N1], all: true }],
  ])('400 on a bad body (%s)', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(markOwnNotificationsRead).not.toHaveBeenCalled();
  });
});
