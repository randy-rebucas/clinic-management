import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/queue', async (orig) => ({
  ...(await orig<typeof import('@/lib/data/queue')>()),
  firstCheckedInWaiting: vi.fn(),
  callInWaiting: vi.fn(),
}));
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn() }));
vi.mock('@/lib/queue-consult', () => ({ findConsultBlocker: vi.fn() }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));

import { after } from 'next/server';
import { ConsultTakenError, callInWaiting, firstCheckedInWaiting } from '@/lib/data/queue';
import { getSettings } from '@/lib/settings';
import { findConsultBlocker } from '@/lib/queue-consult';
import { callNextPatient } from '@/lib/automations/queue-auto-call';

const tenantId = '507f1f77bcf86cd7994390cc';
const doctor = '507f1f77bcf86cd7994390ee';
const own = '507f1f77bcf86cd7994390a1';
const unassigned = '507f1f77bcf86cd7994390a2';
const called = { id: own, patientName: 'Ana Cruz', queueNumber: 'W20261105-004' };

/** What each line holds; a line not listed is empty. */
function lines(map: { own?: string; unassigned?: string }) {
  vi.mocked(firstCheckedInWaiting).mockImplementation(async (_t, line) => (line === null ? map.unassigned : map.own) ?? null);
}

describe('callNextPatient', () => {
  beforeEach(() => {
    vi.mocked(getSettings).mockReset().mockResolvedValue({ automationSettings: { autoCallNextPatient: true } } as never);
    vi.mocked(findConsultBlocker).mockReset().mockResolvedValue(null);
    vi.mocked(firstCheckedInWaiting).mockReset();
    vi.mocked(callInWaiting).mockReset().mockResolvedValue(called as never);
    vi.mocked(after).mockClear();
  });

  it.each([[{}], [{ autoCallNextPatient: false }]])('does nothing unless the clinic turned it on: %j', async (automationSettings) => {
    vi.mocked(getSettings).mockResolvedValue({ automationSettings } as never);
    lines({ own });

    await expect(callNextPatient(tenantId, doctor)).resolves.toBeNull();
    expect(callInWaiting).not.toHaveBeenCalled();
  });

  it("calls the first in this doctor's line and tells them", async () => {
    lines({ own, unassigned });

    const result = await callNextPatient(tenantId, doctor);

    expect(result).toEqual({ name: 'Ana Cruz', number: 'W-004' });
    expect(callInWaiting).toHaveBeenCalledWith(tenantId, own, doctor);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it("looks in this doctor's checked-in line first", async () => {
    lines({ own });

    await callNextPatient(tenantId, doctor);

    expect(vi.mocked(firstCheckedInWaiting).mock.calls[0].slice(0, 2)).toEqual([tenantId, doctor]);
  });

  it('gives a doctor with an empty line the next unassigned patient', async () => {
    lines({ unassigned });

    await callNextPatient(tenantId, doctor);

    expect(callInWaiting).toHaveBeenCalledWith(tenantId, unassigned, doctor);
    expect(vi.mocked(findConsultBlocker).mock.calls[0][1]).toEqual({ _id: unassigned, doctor });
  });

  it('keeps the unassigned line to itself', async () => {
    lines({ unassigned });

    await callNextPatient(tenantId, null);

    expect(firstCheckedInWaiting).toHaveBeenCalledTimes(1);
    expect(vi.mocked(firstCheckedInWaiting).mock.calls[0][1]).toBeNull();
    expect(callInWaiting).toHaveBeenCalledWith(tenantId, unassigned, null);
  });

  it('calls nobody when both lines are empty', async () => {
    lines({});

    await expect(callNextPatient(tenantId, doctor)).resolves.toBeNull();
    expect(callInWaiting).not.toHaveBeenCalled();
  });

  it('respects the one-in-consult rule', async () => {
    lines({ own });
    vi.mocked(findConsultBlocker).mockResolvedValue('busy');

    await expect(callNextPatient(tenantId, doctor)).resolves.toBeNull();
    expect(callInWaiting).not.toHaveBeenCalled();
  });

  it('steps aside when a desk called the patient first', async () => {
    lines({ own });
    vi.mocked(callInWaiting).mockResolvedValue(null);

    await expect(callNextPatient(tenantId, doctor)).resolves.toBeNull();
    expect(after).not.toHaveBeenCalled();
  });

  it('steps aside when the unique index says the doctor is already taken', async () => {
    lines({ own });
    vi.mocked(callInWaiting).mockRejectedValue(new ConsultTakenError());
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(callNextPatient(tenantId, doctor)).resolves.toBeNull();
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('never fails the consult that just ended', async () => {
    vi.mocked(getSettings).mockRejectedValue(new Error('down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(callNextPatient(tenantId, doctor)).resolves.toBeNull();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
