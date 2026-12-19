import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/lib/auth-helpers', () => ({ requirePermission: vi.fn(async () => null) }));
vi.mock('@/lib/api/tenant-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(),
}));
vi.mock('@/lib/data/queue', async (orig) => ({
  ...(await orig<typeof import('@/lib/data/queue')>()),
  getQueueRow: vi.fn(),
  getQueueEntry: vi.fn(async (_t: string, id: string) => ({ _id: id })),
  updateQueueEntry: vi.fn(),
  cancelQueueEntry: vi.fn(),
}));
vi.mock('@/lib/data/doctors', () => ({ doctorExists: vi.fn(async () => true) }));
vi.mock('@/lib/data/rooms', () => ({ roomExists: vi.fn(async () => true) }));
vi.mock('@/lib/data/visits', () => ({ openVisitSince: vi.fn() }));
vi.mock('@/lib/queue-consult', () => ({ findConsultBlocker: vi.fn() }));
vi.mock('@/lib/automations/queue-auto-call', () => ({ callNextPatient: vi.fn() }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));

import { after } from 'next/server';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { ConsultTakenError, QueueChangedError, getQueueRow, updateQueueEntry } from '@/lib/data/queue';
import { openVisitSince } from '@/lib/data/visits';
import { findConsultBlocker } from '@/lib/queue-consult';
import { callNextPatient } from '@/lib/automations/queue-auto-call';
import { PUT } from '@/app/api/queue/[id]/route';

const TENANT = '507f1f77bcf86cd7994390cc';
const ENTRY = '507f1f77bcf86cd7994390dd';
const PATIENT = '507f1f77bcf86cd7994390aa';
const DR_A = '507f1f77bcf86cd7994390ee';
const DR_B = '507f1f77bcf86cd7994390ff';
const VISIT = '507f1f77bcf86cd7994390bb';

/** The stored row; updateQueueEntry (mocked) writes its changes into it, as the database would. */
function entry(fields: Record<string, unknown>) {
  const doc: any = {
    id: ENTRY,
    tenantId: TENANT,
    patientId: PATIENT,
    doctorId: DR_A,
    appointmentId: null,
    visitId: null,
    priority: 0,
    queuedAt: new Date(),
    startedAt: null,
    calledAt: null,
    completedAt: null,
    checkedInAt: null,
    awayReason: null,
    vitals: null,
    ...fields,
  };
  vi.mocked(getQueueRow).mockReset().mockResolvedValue(doc);
  vi.mocked(updateQueueEntry).mockReset().mockImplementation(async (current: any, set: any) => Object.assign(current, set));
  return doc;
}

const saved = () => vi.mocked(updateQueueEntry).mock.calls.length > 0;

const put = (body: unknown) =>
  PUT(new NextRequest(`http://x/api/queue/${ENTRY}`, { method: 'PUT', body: JSON.stringify(body) }), { params: Promise.resolve({ id: ENTRY }) });

describe('PUT /api/queue/[id] call-in', () => {
  beforeEach(() => {
    vi.mocked(requireTenantSession).mockResolvedValue({
      session: { userId: 'u', role: 'admin', tenantId: TENANT } as any,
      tenantId: TENANT,
    });
    vi.mocked(findConsultBlocker).mockReset().mockResolvedValue(null);
    vi.mocked(openVisitSince).mockReset().mockResolvedValue(null);
    vi.mocked(callNextPatient).mockReset().mockResolvedValue(null);
  });

  it('refuses a fractional wait: the column holds whole minutes', async () => {
    entry({ status: 'waiting' });
    expect((await put({ estimatedWaitTime: 12.5 })).status).toBe(400);
    expect(saved()).toBe(false);
  });

  it('refuses the call-in and saves nothing while the doctor is in consult', async () => {
    const doc = entry({ status: 'waiting' });
    vi.mocked(findConsultBlocker).mockResolvedValue('Ana Cruz (W-003) is still in consult with this doctor.');

    const res = await put({ status: 'in-progress' });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain('Ana Cruz');
    expect(saved()).toBe(false);
    expect(doc.status).toBe('waiting');
  });

  it('calls the patient in when the doctor is free', async () => {
    const doc = entry({ status: 'waiting' });

    const res = await put({ status: 'in-progress' });

    expect(res.status).toBe(200);
    expect(doc.status).toBe('in-progress');
    expect(saved()).toBe(true);
  });

  it('checks the new doctor when moving a patient already in consult', async () => {
    entry({ status: 'in-progress' });
    vi.mocked(findConsultBlocker).mockResolvedValue('busy');

    const res = await put({ doctor: DR_B });

    expect(res.status).toBe(409);
    expect(vi.mocked(findConsultBlocker).mock.calls[0][1].doctor).toBe(DR_B);
  });

  it('leaves edits to a patient already in consult alone', async () => {
    entry({ status: 'in-progress' });

    const res = await put({ status: 'in-progress', notes: 'x' });

    expect(res.status).toBe(200);
    expect(findConsultBlocker).not.toHaveBeenCalled();
  });

  it('does not check when a consult ends', async () => {
    entry({ status: 'in-progress' });

    await put({ status: 'completed' });

    expect(findConsultBlocker).not.toHaveBeenCalled();
  });

  it('puts a patient in consult back on the waiting list and clears the consult clocks', async () => {
    const doc = entry({ status: 'in-progress', startedAt: new Date(), calledAt: new Date() });

    const res = await put({ status: 'waiting' });

    expect(res.status).toBe(200);
    expect(doc.status).toBe('waiting');
    expect(doc.startedAt).toBeNull();
    expect(doc.calledAt).toBeNull();
    expect(saved()).toBe(true);
  });

  it.each(['completed', 'cancelled', 'no-show'])('does not reopen a %s entry', async (status) => {
    const doc = entry({ status });

    const res = await put({ status: 'waiting' });

    expect(res.status).toBe(409);
    expect(doc.status).toBe(status);
    expect(saved()).toBe(false);
  });

  describe('the lab round trip', () => {
    it('sends a patient in consult to the lab, keeping their place and their open visit', async () => {
      vi.mocked(openVisitSince).mockResolvedValue(VISIT);
      const queuedAt = new Date('2026-11-05T01:00:00Z');
      const doc = entry({ status: 'in-progress', startedAt: new Date(), calledAt: new Date(), queuedAt, priority: 1 });

      const res = await put({ status: 'away' });

      expect(res.status).toBe(200);
      expect(doc.status).toBe('away');
      expect(doc.startedAt).toBeNull();
      expect(doc.calledAt).toBeNull();
      expect(doc.visitId).toBe(VISIT);
      expect(doc.queuedAt).toBe(queuedAt);
      expect(doc.priority).toBe(1);
    });

    it.each(['waiting', 'away', 'completed', 'cancelled', 'no-show'])('refuses to send a %s entry to the lab', async (status) => {
      const doc = entry({ status });

      const res = await put({ status: 'away' });

      expect(res.status).toBe(409);
      expect(saved()).toBe(false);
    });

    it('returns them to the line, and picks up a visit saved while they were out', async () => {
      vi.mocked(openVisitSince).mockResolvedValue(VISIT);
      const doc = entry({ status: 'away' });

      const res = await put({ status: 'waiting' });

      expect(res.status).toBe(200);
      expect(doc.status).toBe('waiting');
      expect(doc.visitId).toBe(VISIT);
    });

    it('cannot be called straight in from the lab', async () => {
      const doc = entry({ status: 'away' });

      const res = await put({ status: 'in-progress' });

      expect(res.status).toBe(409);
      expect(saved()).toBe(false);
      expect(findConsultBlocker).not.toHaveBeenCalled();
    });

    it('only looks for visits from this stay in the queue', async () => {
      const queuedAt = new Date('2026-11-05T01:00:00Z');
      entry({ status: 'in-progress', queuedAt });

      await put({ status: 'away' });

      expect(openVisitSince).toHaveBeenCalledWith(TENANT, PATIENT, queuedAt);
    });
  });

  describe('a patient who is not here', () => {
    it('frees the doctor when a called patient does not answer, keeping their place', async () => {
      const queuedAt = new Date('2026-11-05T01:00:00Z');
      const doc = entry({ status: 'in-progress', startedAt: new Date(), calledAt: new Date(), queuedAt, priority: 1 });

      const res = await put({ status: 'away', awayReason: 'missed' });

      expect(res.status).toBe(200);
      expect(doc.status).toBe('away');
      expect(doc.awayReason).toBe('missed');
      expect(doc.startedAt).toBeNull();
      expect(doc.calledAt).toBeNull();
      expect(doc.queuedAt).toBe(queuedAt);
      expect(doc.priority).toBe(1);
    });

    it('can be held straight from the line', async () => {
      const doc = entry({ status: 'waiting' });

      const res = await put({ status: 'away', awayReason: 'missed' });

      expect(res.status).toBe(200);
      expect(doc.awayReason).toBe('missed');
    });

    it('records the lab as the reason when none is given', async () => {
      const doc = entry({ status: 'in-progress' });

      await put({ status: 'away' });

      expect(doc.awayReason).toBe('lab');
    });

    it.each(['away', 'completed', 'cancelled', 'no-show'])('refuses to hold a %s entry', async (status) => {
      const doc = entry({ status });

      const res = await put({ status: 'away', awayReason: 'missed' });

      expect(res.status).toBe(409);
      expect(saved()).toBe(false);
    });

    it.each(['waiting', 'no-show'])('clears the reason when they move on to %s', async (status) => {
      const doc = entry({ status: 'away', awayReason: 'missed' });

      const res = await put({ status });

      expect(res.status).toBe(200);
      expect(doc.status).toBe(status);
      expect(doc.awayReason).toBeNull();
    });

    it('ignores a reason sent without a move to away', async () => {
      const doc = entry({ status: 'waiting' });

      await put({ notes: 'x', awayReason: 'missed' });

      expect(doc.awayReason).toBeNull();
    });

    it('cannot be called straight in while held', async () => {
      const doc = entry({ status: 'away', awayReason: 'missed' });

      const res = await put({ status: 'in-progress' });

      expect(res.status).toBe(409);
      expect(saved()).toBe(false);
    });
  });

  describe('when the consult ends', () => {
    it('updates the line once, leaving it to the call-in when someone was called', async () => {
      vi.mocked(after).mockClear();
      entry({ status: 'in-progress' });
      await put({ status: 'completed' });
      expect(after).toHaveBeenCalledTimes(2); // appointment sync and the line

      vi.mocked(after).mockClear();
      entry({ status: 'in-progress' });
      vi.mocked(callNextPatient).mockResolvedValue({ name: 'Ana Cruz', number: 'W-004' });
      await put({ status: 'completed' });
      expect(after).toHaveBeenCalledTimes(1); // appointment sync
    });

    it('calls in the next patient for this doctor and says who', async () => {
      entry({ status: 'in-progress' });
      vi.mocked(callNextPatient).mockResolvedValue({ name: 'Ana Cruz', number: 'W-004' });

      const res = await put({ status: 'completed' });

      expect(vi.mocked(callNextPatient).mock.calls[0][1]).toBe(DR_A);
      expect((await res.json()).nextCalled).toEqual({ name: 'Ana Cruz', number: 'W-004' });
    });

    it.each(['waiting', 'away'])('calls nobody when a %s patient is closed, since no consult ended', async (status) => {
      entry({ status });

      await put({ status: 'completed' });

      expect(callNextPatient).not.toHaveBeenCalled();
    });

    it.each(['waiting', 'away', 'no-show', 'cancelled'])('calls nobody when a patient in consult moves to %s', async (status) => {
      entry({ status: 'in-progress' });

      await put({ status });

      expect(callNextPatient).not.toHaveBeenCalled();
    });

    it('calls nobody when the automation is skipped', async () => {
      entry({ status: 'in-progress' });

      await put({ status: 'completed', _skipAutomation: true });

      expect(callNextPatient).not.toHaveBeenCalled();
    });
  });

  it('reports a lost race on the unique index as a conflict', async () => {
    entry({ status: 'waiting' });
    vi.mocked(updateQueueEntry).mockRejectedValue(new ConsultTakenError());

    const res = await put({ status: 'in-progress' });

    expect(res.status).toBe(409);
  });
});

describe('PUT /api/queue/[id] from a screen that is behind', () => {
  beforeEach(() => {
    vi.mocked(requireTenantSession).mockResolvedValue({
      session: { userId: 'u', role: 'admin', tenantId: TENANT } as any,
      tenantId: TENANT,
    });
    vi.mocked(findConsultBlocker).mockReset().mockResolvedValue(null);
    vi.mocked(callNextPatient).mockReset().mockResolvedValue(null as any);
  });

  it.each([
    ['no-show', 'completed'],
    ['cancelled', 'in-progress'],
    ['completed', 'no-show'],
  ])('leaves a %s entry alone when told %s', async (status, next) => {
    const doc = entry({ status });
    const res = await put({ status: next });
    expect(res.status).toBe(409);
    expect(doc.status).toBe(status);
    expect(saved()).toBe(false);
  });

  it('still lets a finished entry take other edits', async () => {
    entry({ status: 'completed' });
    expect((await put({ notes: 'left a note' })).status).toBe(200);
    expect(saved()).toBe(true);
    expect(vi.mocked(updateQueueEntry).mock.calls[0][2]).toEqual({ guardStatus: false });
  });

  it('saves a status change only if the status is still the one it read', async () => {
    entry({ status: 'in-progress' });
    expect((await put({ status: 'completed' })).status).toBe(200);
    expect(vi.mocked(updateQueueEntry).mock.calls[0][2]).toEqual({ guardStatus: true });
  });

  it('losing the race to another desk is a 409, and does not call the next patient', async () => {
    entry({ status: 'in-progress' });
    vi.mocked(updateQueueEntry).mockRejectedValue(new QueueChangedError());
    const res = await put({ status: 'completed' });
    expect(res.status).toBe(409);
    expect(callNextPatient).not.toHaveBeenCalled();
  });
});
