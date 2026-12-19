import { beforeEach, describe, it, expect, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/queue', () => ({ listQueue: vi.fn(), consultAverages: vi.fn(), saveWaitEstimates: vi.fn() }));
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn(async () => ({ appointmentSettings: { defaultDuration: 20 } })) }));
vi.mock('@/lib/clinic-timezone', () => ({ getTenantTimezone: vi.fn(async () => 'Asia/Manila') }));

import { consultAverages, listQueue, saveWaitEstimates } from '@/lib/data/queue';
import { consultMinutesByDoctor, estimateWaits, refreshQueueWaits } from '@/lib/queue-wait';

const doctor = (id: string) => ({ _id: id });
const waiting = (d?: { _id: string }) => ({ status: 'waiting', doctor: d });
const seeing = (d?: { _id: string }) => ({ status: 'in-progress', doctor: d });

describe('consultMinutesByDoctor', () => {
  it('keeps doctors with two or more consults today, never under five minutes', async () => {
    vi.mocked(consultAverages).mockReset().mockResolvedValue([
      { doctor: 'a', avg: 12, n: 2 },
      { doctor: 'b', avg: 30, n: 1 },
      { doctor: 'c', avg: 2, n: 3 },
    ]);
    const todayStart = new Date('2026-11-05T00:00:00Z');

    const result = await consultMinutesByDoctor('t1', todayStart);

    expect(consultAverages).toHaveBeenCalledWith('t1', todayStart);
    expect([...result]).toEqual([['a', 12], ['c', 5]]);
  });
});

describe('refreshQueueWaits', () => {
  const tenantId = '507f1f77bcf86cd7994390cc';
  const dr = '507f1f77bcf86cd7994390ee';
  let n = 0;
  const row = (status: string, estimatedWaitTime: number | null = null) => ({ id: `q${++n}`, status, doctorId: dr, estimatedWaitTime });

  const line = (entries: unknown[]) => vi.mocked(listQueue).mockResolvedValue(entries as never);
  const writes = () => vi.mocked(saveWaitEstimates).mock.calls[0][1];

  beforeEach(() => {
    vi.mocked(consultAverages).mockReset().mockResolvedValue([]);
    vi.mocked(saveWaitEstimates).mockReset();
  });

  it('saves the estimates the staff page shows, for those still waiting', async () => {
    const first = row('waiting');
    const second = row('waiting');
    line([row('in-progress'), first, second]);

    await refreshQueueWaits(tenantId);

    expect(writes()).toEqual([{ id: first.id, minutes: 10 }, { id: second.id, minutes: 30 }]);
    expect(vi.mocked(saveWaitEstimates).mock.calls[0][0]).toBe(tenantId);
  });

  it("follows the doctor's pace once a visit completes", async () => {
    vi.mocked(consultAverages).mockResolvedValue([{ doctor: dr, avg: 40, n: 2 }]);
    line([row('waiting', 0), row('waiting', 20)]);

    await refreshQueueWaits(tenantId);

    expect(writes()).toHaveLength(1);
    expect(writes()[0].minutes).toBe(40);
  });

  it('writes nothing when no estimate moved', async () => {
    line([row('waiting', 0), row('waiting', 20)]);

    await refreshQueueWaits(tenantId);

    expect(writes()).toEqual([]);
  });

  it('clears the estimate of a patient out of the line, and only if they have one', async () => {
    const held = row('away', 25);
    line([held, row('away')]);

    await refreshQueueWaits(tenantId);

    expect(writes()).toEqual([{ id: held.id, minutes: null }]);
  });

  it('never fails the change that triggered it', async () => {
    line([]);
    vi.mocked(consultAverages).mockRejectedValue(new Error('down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(refreshQueueWaits(tenantId)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('estimateWaits', () => {
  it('leaves a patient at the lab out of the line, and they keep their place on return', () => {
    const atLab = { status: 'away', doctor: doctor('a') };
    const next = waiting(doctor('a'));
    const waits = estimateWaits([atLab, next], new Map(), 15);
    expect(waits.has(atLab)).toBe(false);
    expect(waits.get(next)).toMatchObject({ position: 1, estimatedWaitTime: 0 });

    const back = waiting(doctor('a'));
    expect(estimateWaits([back, next], new Map(), 15).get(back)).toMatchObject({ position: 1 });
    expect(estimateWaits([back, next], new Map(), 15).get(next)).toMatchObject({ position: 2 });
  });

  it('counts each doctor’s line on its own', () => {
    const a1 = waiting(doctor('a'));
    const b1 = waiting(doctor('b'));
    const a2 = waiting(doctor('a'));
    const waits = estimateWaits([a1, b1, a2], new Map(), 15);
    expect(waits.get(a1)).toMatchObject({ position: 1, estimatedWaitTime: 0 });
    expect(waits.get(b1)).toMatchObject({ position: 1, estimatedWaitTime: 0 });
    expect(waits.get(a2)).toMatchObject({ position: 2, estimatedWaitTime: 15 });
  });

  it('adds half a consultation when the doctor is busy, rounded to five minutes', () => {
    const next = waiting(doctor('a'));
    const waits = estimateWaits([seeing(doctor('a')), next], new Map(), 15);
    expect(waits.get(next)?.estimatedWaitTime).toBe(10);
  });

  it('uses the doctor’s average today over the clinic default', () => {
    const first = waiting(doctor('a'));
    const second = waiting(doctor('a'));
    const waits = estimateWaits([first, second], new Map([['a', 30]]), 15);
    expect(waits.get(second)).toMatchObject({ estimatedWaitTime: 30, consultMinutes: 30 });
  });

  it('gives no estimate for someone already being seen, and shares a line for unassigned patients', () => {
    const called = seeing();
    const one = waiting();
    const two = waiting();
    const waits = estimateWaits([called, one, two], new Map(), 10);
    expect(waits.has(called)).toBe(false);
    expect(waits.get(two)?.position).toBe(2);
  });
});
