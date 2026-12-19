import { beforeEach, describe, it, expect, vi } from 'vitest';
import { newId } from '@/lib/db/ids';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/queue', () => ({ closeQueueDay: vi.fn(async () => [1, 2, 3]), appointmentServedInQueue: vi.fn(async () => false) }));
vi.mock('@/lib/data/appointments', () => ({
  ACTIVE_STATUSES: ['pending', 'scheduled', 'confirmed', 'rescheduled'],
  openAppointmentsInRange: vi.fn(async () => []),
  setAppointmentStatusIf: vi.fn(async () => 'scheduled'),
}));
vi.mock('@/lib/data/visits', () => ({ hadVisitBetween: vi.fn(async () => false) }));
vi.mock('@/lib/webhook-model-hooks', () => ({ appointmentStatusWebhook: vi.fn() }));
vi.mock('@/lib/automations/shared', () => ({
  errorMessage: (e: unknown) => String(e),
  forEachTenant: async (_id: unknown, fn: (t: unknown) => Promise<unknown>) => {
    const tenant = { tenantId: 't', timezone: 'Asia/Manila' };
    return [{ tenantId: 't', success: true, result: await fn(tenant) }];
  },
}));

import { appointmentServedInQueue, closeQueueDay } from '@/lib/data/queue';
import { openAppointmentsInRange, setAppointmentStatusIf } from '@/lib/data/appointments';
import { hadVisitBetween } from '@/lib/data/visits';
import { appointmentStatusWebhook } from '@/lib/webhook-model-hooks';
import { runEndOfDayCleanup } from '@/lib/automations/end-of-day-cleanup';

const past = { id: 'a1', patientId: 'p1', appointmentDate: new Date('2026-11-04T00:00:00Z'), appointmentTime: '09:00', scheduledAt: null, duration: 30 };

describe('runEndOfDayCleanup', () => {
  beforeEach(() => vi.clearAllMocks());

  it('closes the queue: those not seen are cancelled unless asked otherwise', async () => {
    const result = await runEndOfDayCleanup();

    expect(vi.mocked(closeQueueDay).mock.calls[0][0]).toBe('t');
    expect(vi.mocked(closeQueueDay).mock.calls[0][2]).toBe('cancelled');
    expect(result.queues).toMatchObject({ matched: 6, updated: 6 });

    await runEndOfDayCleanup({ queueCompletionStatus: 'completed' });
    expect(vi.mocked(closeQueueDay).mock.calls[1][2]).toBe('completed');
  });

  it('marks an unattended past appointment a no-show and sends the status webhook', async () => {
    vi.mocked(openAppointmentsInRange).mockResolvedValue([past] as never);

    const result = await runEndOfDayCleanup();

    expect(setAppointmentStatusIf).toHaveBeenCalledWith('t', 'a1', expect.any(Array), 'no-show');
    expect(appointmentStatusWebhook).toHaveBeenCalledWith([{ id: 'a1', previous: 'scheduled' }]);
    expect(result.appointments).toMatchObject({ matched: 1, updated: 1 });
  });

  it.each([
    ['served in the queue', () => vi.mocked(appointmentServedInQueue).mockResolvedValue(true)],
    ['seen in a visit', () => vi.mocked(hadVisitBetween).mockResolvedValue(true)],
  ])('marks an appointment completed when the patient was %s', async (_label, arrange) => {
    vi.mocked(openAppointmentsInRange).mockResolvedValue([past] as never);
    arrange();

    await runEndOfDayCleanup();

    expect(vi.mocked(setAppointmentStatusIf).mock.calls[0][3]).toBe('completed');
  });

  it('leaves an appointment that has not ended yet', async () => {
    vi.mocked(openAppointmentsInRange).mockResolvedValue([{ ...past, appointmentDate: null, scheduledAt: new Date(Date.now() + 3_600_000) }] as never);

    await runEndOfDayCleanup();

    expect(setAppointmentStatusIf).not.toHaveBeenCalled();
  });

  it('sends no webhook when another run closed it first', async () => {
    vi.mocked(openAppointmentsInRange).mockResolvedValue([past] as never);
    vi.mocked(setAppointmentStatusIf).mockResolvedValue(null);

    const result = await runEndOfDayCleanup();

    expect(appointmentStatusWebhook).not.toHaveBeenCalled();
    expect(result.appointments.updated).toBe(0);
  });
});
