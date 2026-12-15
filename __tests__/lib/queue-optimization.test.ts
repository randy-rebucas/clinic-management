import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/queue', () => ({ listQueue: vi.fn(), reassignWaitingDoctor: vi.fn(), setQueueRoom: vi.fn() }));
vi.mock('@/lib/data/appointments', () => ({ bookedDoctors: vi.fn(async () => new Map()), appointmentsSince: vi.fn() }));
vi.mock('@/lib/data/doctors', () => ({ listDoctorSummaries: vi.fn() }));
vi.mock('@/lib/data/rooms', () => ({ listRooms: vi.fn(async () => []) }));
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn() }));
vi.mock('@/lib/logger', () => ({ default: { error: vi.fn(), info: vi.fn() } }));

import { getSettings } from '@/lib/settings';
import { listQueue, reassignWaitingDoctor, setQueueRoom } from '@/lib/data/queue';
import { appointmentsSince, bookedDoctors } from '@/lib/data/appointments';
import { listDoctorSummaries } from '@/lib/data/doctors';
import { listRooms } from '@/lib/data/rooms';
import { optimizeQueue, optimizeQueueScheduling } from '@/lib/automations/queue-optimization';

const tenantId = '507f1f77bcf86cd7994390cc';
let n = 0;
const id = () => `507f1f77bcf86cd7994${String(++n).padStart(5, '0')}`;
const doc = (first: string, specialization: string | null = null, status = 'active') => ({ id: id(), firstName: first, lastName: 'Doc', status, specialization });
const row = (status: string, doctorId: string | null, extra: Record<string, unknown> = {}) => ({
  id: id(),
  status,
  doctorId,
  roomId: null,
  appointmentId: null,
  queuedAt: new Date(),
  ...extra,
});

describe('Queue Optimization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(reassignWaitingDoctor).mockResolvedValue(true);
  });

  describe('optimizeQueue', () => {
    it('should return early if feature is disabled', async () => {
      vi.mocked(getSettings).mockResolvedValue({ automationSettings: { autoQueueOptimization: false } } as any);

      const result = await optimizeQueue(tenantId);

      expect(result.optimized).toBe(false);
      expect(result.changes).toHaveLength(0);
      expect(listQueue).not.toHaveBeenCalled();
    });

    it('moves a waiting patient from a busy doctor to a free doctor with a shorter queue', async () => {
      vi.mocked(getSettings).mockResolvedValue({ automationSettings: { autoQueueOptimization: true } } as any);
      const busy = doc('Busy');
      const free = doc('Free');
      const booked = row('waiting', busy.id, { appointmentId: 'apt1' });
      const walkIn1 = row('waiting', busy.id);
      const walkIn2 = row('waiting', busy.id);
      vi.mocked(listQueue).mockResolvedValue([row('in-progress', busy.id, { roomId: 'r1' }), booked, walkIn1, walkIn2] as any);
      vi.mocked(bookedDoctors).mockResolvedValue(new Map([['apt1', busy.id]]));
      vi.mocked(listDoctorSummaries).mockResolvedValue([busy, free] as any);

      const result = await optimizeQueue(tenantId);

      // Busy doctor has 3 waiting; moving one walk-in to the free doctor balances to 2/1,
      // and the patient who booked the busy doctor is never moved.
      expect(result.optimized).toBe(true);
      expect(result.changes).toHaveLength(1);
      expect(result.changes[0]).toMatchObject({ queueId: walkIn1.id, oldValue: 'Busy Doc', newValue: 'Free Doc' });
      expect(reassignWaitingDoctor).toHaveBeenCalledTimes(1);
      expect(reassignWaitingDoctor).toHaveBeenCalledWith(tenantId, walkIn1.id, busy.id, free.id);
      expect(result.metrics.totalPatients).toBe(4);
      expect(vi.mocked(listQueue).mock.calls[0][1]).toMatchObject({ statuses: ['waiting', 'in-progress'], order: 'joined' });
    });

    it('never reassigns when no other doctor is free', async () => {
      vi.mocked(getSettings).mockResolvedValue({ automationSettings: { autoQueueOptimization: true } } as any);
      const only = doc('Only');
      vi.mocked(listQueue).mockResolvedValue([row('in-progress', only.id), row('waiting', only.id), row('waiting', only.id)] as any);
      vi.mocked(listDoctorSummaries).mockResolvedValue([only] as any);

      const result = await optimizeQueue(tenantId);

      expect(result.changes).toHaveLength(0);
      expect(reassignWaitingDoctor).not.toHaveBeenCalled();
    });

    it('keeps a patient with a doctor of the same specialty, and never moves them to an inactive one', async () => {
      vi.mocked(getSettings).mockResolvedValue({ automationSettings: { autoQueueOptimization: true } } as any);
      const busy = doc('Busy', 'Pediatrics');
      const other = doc('Other', 'Cardiology');
      const away = doc('Away', 'Pediatrics', 'on-leave');
      vi.mocked(listQueue).mockResolvedValue([row('in-progress', busy.id), row('waiting', busy.id), row('waiting', busy.id), row('waiting', busy.id)] as any);
      vi.mocked(listDoctorSummaries).mockResolvedValue([busy, other, away] as any);

      const result = await optimizeQueue(tenantId);

      expect(result.changes).toHaveLength(0);
    });

    it('gives a free room to a patient in consult without one, only with auto assign on', async () => {
      vi.mocked(getSettings).mockResolvedValue({
        automationSettings: { autoQueueOptimization: true },
        queueSettings: { autoAssignRooms: true },
      } as any);
      const dr = doc('Dr');
      const seen = row('in-progress', dr.id);
      vi.mocked(listQueue).mockResolvedValue([row('in-progress', null, { roomId: 'used' }), seen] as any);
      vi.mocked(listDoctorSummaries).mockResolvedValue([dr] as any);
      vi.mocked(listRooms).mockResolvedValue([{ id: 'used', name: 'Room 1' }, { id: 'free', name: 'Room 2' }] as any);

      const result = await optimizeQueue(tenantId);

      expect(setQueueRoom).toHaveBeenCalledWith(tenantId, seen.id, 'free');
      expect(result.changes).toEqual([expect.objectContaining({ queueId: seen.id, newValue: 'Room 2' })]);
    });
  });

  describe('optimizeQueueScheduling', () => {
    it('should provide scheduling recommendations', async () => {
      vi.mocked(appointmentsSince).mockResolvedValue([
        { appointmentDate: new Date('2024-01-15T00:00:00Z'), appointmentTime: '10:00', doctorId: id(), status: 'scheduled' },
        { appointmentDate: new Date('2024-01-15T00:00:00Z'), appointmentTime: '10:30', doctorId: id(), status: 'scheduled' },
      ]);

      const result = await optimizeQueueScheduling(tenantId);

      expect(result.success).toBe(true);
      // Peak hour is read from the clinic-local appointmentTime (10:00), not a UTC Date.
      expect(result.recommendations).toEqual([
        expect.objectContaining({ type: 'time-slot', recommendation: expect.stringContaining('10:00') }),
      ]);
    });

    it('handles a tenant with no appointments', async () => {
      vi.mocked(appointmentsSince).mockResolvedValue([]);

      const result = await optimizeQueueScheduling(tenantId);

      expect(result.success).toBe(true);
      expect(result.recommendations).toEqual([]);
    });
  });
});
