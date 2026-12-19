import { describe, it, expect, beforeEach, vi } from 'vitest';
import { newId } from '@/lib/db/ids';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/queue', () => ({
  listQueue: vi.fn(async () => []),
  populateQueue: vi.fn(async (_t: string, rows: unknown[]) => rows),
  consultAverages: vi.fn(async () => []),
}));
vi.mock('@/app/lib/dal', () => ({ verifySession: vi.fn() }));
vi.mock('@/lib/clinic-checkin', () => ({ checkInQr: vi.fn() }));
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn() }));
vi.mock('@/lib/clinic-timezone', () => ({ getTenantTimezone: vi.fn(async () => 'Asia/Manila') }));

import { consultAverages, listQueue } from '@/lib/data/queue';
import { rememberedConsultMinutes } from '@/lib/queue-display';

const today = new Date('2026-11-06T00:00:00Z');
const waiting = { _id: 'w', status: 'waiting' };
const inConsult = (id: string) => ({ _id: id, status: 'in-progress' });

describe('rememberedConsultMinutes', () => {
  let tenantId: string;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(consultAverages).mockResolvedValue([] as never);
    tenantId = String(newId());
  });

  it('reads once for polls that see the same consults', async () => {
    await rememberedConsultMinutes(tenantId, today, [waiting, inConsult('a'), inConsult('b')]);
    await rememberedConsultMinutes(tenantId, today, [inConsult('b'), inConsult('a')]);
    expect(consultAverages).toHaveBeenCalledTimes(1);
  });

  it('reads again once a consult starts or finishes', async () => {
    await rememberedConsultMinutes(tenantId, today, [inConsult('a')]);
    await rememberedConsultMinutes(tenantId, today, []);
    expect(consultAverages).toHaveBeenCalledTimes(2);
  });

  it('never shares between clinics', async () => {
    await rememberedConsultMinutes(tenantId, today, []);
    await rememberedConsultMinutes(String(newId()), today, []);
    expect(consultAverages).toHaveBeenCalledTimes(2);
  });

  it('starts fresh each day', async () => {
    await rememberedConsultMinutes(tenantId, today, []);
    await rememberedConsultMinutes(tenantId, new Date('2026-11-07T00:00:00Z'), []);
    expect(consultAverages).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read', async () => {
    vi.mocked(consultAverages).mockRejectedValueOnce(new Error('throttled') as never);
    await expect(rememberedConsultMinutes(tenantId, today, [])).rejects.toThrow('throttled');
    await rememberedConsultMinutes(tenantId, today, []);
    expect(consultAverages).toHaveBeenCalledTimes(2);
  });
});
