import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/lib/auth-helpers', () => ({ requirePermission: vi.fn(async () => null) }));
vi.mock('@/lib/api/tenant-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(),
}));
vi.mock('@/lib/audit', () => ({ logRecordOpened: vi.fn() }));
vi.mock('@/lib/data/visits', () => ({
  VisitInputError: class extends Error {},
  updateVisit: vi.fn(),
  visitDocs: vi.fn(async (rows: any[]) => rows.map((r) => ({ _id: r.id, status: r.status, patient: r.patientId }))),
  populateVisits: vi.fn(async (_t: string, docs: unknown[]) => docs),
  getVisit: vi.fn(),
  deleteVisit: vi.fn(),
}));
vi.mock('@/lib/data/appointments', () => ({ patientAtClinic: vi.fn(async () => true) }));
vi.mock('@/lib/data/users', () => ({ findTenantAccount: vi.fn(async () => ({})) }));
vi.mock('@/lib/data/queue', () => ({
  newestEntryOfPatient: vi.fn(),
  updateQueueEntry: vi.fn(async (current: any, set: any) => ({ ...current, ...set })),
}));
vi.mock('@/lib/queue-consult', () => ({ findConsultBlocker: vi.fn(async () => null) }));
vi.mock('@/lib/automations/queue-auto-call', () => ({ callNextPatient: vi.fn() }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));

import { after } from 'next/server';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { updateVisit } from '@/lib/data/visits';
import { newestEntryOfPatient } from '@/lib/data/queue';
import { callNextPatient } from '@/lib/automations/queue-auto-call';
import { PUT } from '@/app/api/visits/[id]/route';

const TENANT = '507f1f77bcf86cd7994390cc';
const VISIT = '507f1f77bcf86cd7994390dd';
const doctor = '507f1f77bcf86cd7994390ee';

function visitNow(oldStatus: string) {
  vi.mocked(updateVisit).mockImplementation(async (_t, _id, input) => ({
    before: oldStatus as any,
    row: { id: VISIT, patientId: '507f1f77bcf86cd7994390ff', status: (input.status ?? oldStatus) as any, followUpDate: null } as any,
  }));
}

const put = (status: string) =>
  PUT(new NextRequest(`http://x/api/visits/${VISIT}`, { method: 'PUT', body: JSON.stringify({ status }) }), { params: Promise.resolve({ id: VISIT }) });

describe('PUT /api/visits/[id] calling the next patient', () => {
  beforeEach(() => {
    vi.mocked(requireTenantSession).mockResolvedValue({
      session: { userId: 'u', role: 'admin', tenantId: TENANT } as any,
      tenantId: TENANT,
    });
    vi.mocked(callNextPatient).mockReset().mockResolvedValue(null);
    vi.mocked(newestEntryOfPatient).mockReset();
    vi.mocked(after).mockClear();
    visitNow('open');
  });

  // Closing always schedules billing; anything more is the line being updated.
  describe('updating the line', () => {
    it('updates it when a closed visit moved someone and nobody was called', async () => {
      vi.mocked(newestEntryOfPatient).mockResolvedValue({ id: 'q1', status: 'in-progress', doctorId: doctor } as never);

      await put('closed');

      expect(after).toHaveBeenCalledTimes(2);
    });

    it('leaves it to the call-in when someone was called', async () => {
      vi.mocked(newestEntryOfPatient).mockResolvedValue({ id: 'q1', status: 'in-progress', doctorId: doctor } as never);
      vi.mocked(callNextPatient).mockResolvedValue({ name: 'Ana Cruz', number: 'W-004' });

      await put('closed');

      expect(after).toHaveBeenCalledTimes(1);
    });

    it('does nothing when no queue entry changed', async () => {
      vi.mocked(newestEntryOfPatient).mockResolvedValue(null as never);

      await put('closed');

      expect(after).toHaveBeenCalledTimes(1);
    });

    it('updates it when a cancelled visit takes someone out of the line', async () => {
      vi.mocked(newestEntryOfPatient).mockResolvedValue({ id: 'q1', status: 'waiting', doctorId: doctor } as never);

      await put('cancelled');

      expect(after).toHaveBeenCalledTimes(1);
    });
  });

  it('calls the next patient for this doctor when the visit ends a consult', async () => {
    vi.mocked(newestEntryOfPatient).mockResolvedValue({ id: 'q1', status: 'in-progress', doctorId: doctor } as never);
    vi.mocked(callNextPatient).mockResolvedValue({ name: 'Ana Cruz', number: 'W-004' });

    const res = await put('closed');

    expect(vi.mocked(callNextPatient).mock.calls[0][1]).toBe(doctor);
    expect((await res.json()).nextCalled).toEqual({ name: 'Ana Cruz', number: 'W-004' });
  });

  it('calls nobody when the patient had already left the queue, as with Mark seen first', async () => {
    vi.mocked(newestEntryOfPatient).mockResolvedValue(null as never);

    await put('closed');

    expect(callNextPatient).not.toHaveBeenCalled();
  });

  it.each(['away', 'waiting'])('calls nobody when closing the note of a %s patient', async (status) => {
    vi.mocked(newestEntryOfPatient).mockResolvedValue({ id: 'q1', status, doctorId: doctor } as never);

    await put('closed');

    expect(callNextPatient).not.toHaveBeenCalled();
  });

  it('calls nobody when a visit is cancelled', async () => {
    vi.mocked(newestEntryOfPatient).mockResolvedValue({ id: 'q1', status: 'in-progress', doctorId: doctor } as never);

    await put('cancelled');

    expect(callNextPatient).not.toHaveBeenCalled();
  });
});
