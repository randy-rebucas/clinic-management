import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/notifications', () => ({ insertNotifications: vi.fn() }));
vi.mock('@/lib/push-notifications', () => ({ sendPushToUserDevices: vi.fn() }));
vi.mock('@/lib/data/reps', () => ({ repMutedForUser: vi.fn() }));
vi.mock('@/lib/data/rep-field', () => ({
  visitsDueReminder: vi.fn(),
  markVisitsReminded: vi.fn(),
  productsDueExpiryAlert: vi.fn(),
  markProductsAlerted: vi.fn(),
  mutedRepUserIds: vi.fn(),
}));

import {
  markProductsAlerted,
  markVisitsReminded,
  mutedRepUserIds,
  productsDueExpiryAlert,
  visitsDueReminder,
} from '@/lib/data/rep-field';
import { insertNotifications } from '@/lib/data/notifications';
import { sendPushToUserDevices } from '@/lib/push-notifications';
import {
  expiryAlertMessage,
  processMedrepReminders,
  visitDayLabel,
  visitReminderMessage,
} from '@/lib/automations/medrep-reminders';

const NOW = new Date('2026-10-18T10:00:00Z');
const REP_A = '507f1f77bcf86cd7994390aa';
const REP_B = '507f1f77bcf86cd7994390bb';

describe('medrep reminder messages', () => {
  it('labels visit days relative to now', () => {
    expect(visitDayLabel(new Date('2026-10-18T00:00:00Z'), NOW)).toBe('today');
    expect(visitDayLabel(new Date('2026-10-19T00:00:00Z'), NOW)).toBe('tomorrow');
    expect(visitDayLabel(new Date('2026-10-21T00:00:00Z'), NOW)).toBe('Wed, Oct 21');
  });

  it('names the visit and deep-links to it when there is one', () => {
    const msg = visitReminderMessage(
      [{ _id: 'v1', userId: REP_A, clinicName: 'St. Luke', date: new Date('2026-10-19T00:00:00Z'), time: '09:30' }],
      NOW
    );
    expect(msg.body).toBe('St. Luke, tomorrow at 09:30');
    expect(msg.data).toEqual({ screen: 'visits', id: 'v1' });
  });

  it('summarises several visits, earliest first', () => {
    const msg = visitReminderMessage(
      [
        { _id: 'v2', userId: REP_A, clinicName: 'Later', date: new Date('2026-10-19T00:00:00Z'), time: '14:00' },
        { _id: 'v1', userId: REP_A, clinicName: 'Sooner', date: new Date('2026-10-19T00:00:00Z'), time: '08:00' },
      ],
      NOW
    );
    expect(msg.title).toBe('2 upcoming visits');
    expect(msg.body).toBe('Next: Sooner, tomorrow at 08:00');
    expect(msg.data).toEqual({ screen: 'visits' });
  });

  it('deep-links a single expiring product', () => {
    const msg = expiryAlertMessage([{ _id: 'p1', userId: REP_A, name: 'Amoxil', expiryDate: new Date('2026-11-01T00:00:00Z') }]);
    expect(msg.body).toBe('Amoxil expires on Nov 1, 2026');
    expect(msg.data).toEqual({ screen: 'products', id: 'p1' });
  });
});

describe('processMedrepReminders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sendPushToUserDevices).mockResolvedValue({ sent: true });
    let n = 0;
    vi.mocked(insertNotifications).mockImplementation(async () => [`n${++n}`]);
    vi.mocked(mutedRepUserIds).mockResolvedValue(new Set());
  });

  it('sends one push per rep per kind, skips muted reps, and marks every row handled', async () => {
    vi.mocked(visitsDueReminder).mockResolvedValue([
      { _id: 'v1', userId: REP_A, clinicName: 'A1', date: new Date('2026-10-19T00:00:00Z'), time: '09:00' },
      { _id: 'v2', userId: REP_A, clinicName: 'A2', date: new Date('2026-10-19T00:00:00Z'), time: '11:00' },
      { _id: 'v3', userId: REP_B, clinicName: 'B1', date: new Date('2026-10-19T00:00:00Z'), time: '10:00' },
    ]);
    vi.mocked(productsDueExpiryAlert).mockResolvedValue([
      { _id: 'p1', userId: REP_A, name: 'Amoxil', expiryDate: new Date('2026-11-01T00:00:00Z') },
    ]);
    vi.mocked(mutedRepUserIds).mockResolvedValue(new Set([REP_B]));

    const result = await processMedrepReminders(NOW);

    expect(result).toMatchObject({ success: true, visitReminders: 1, expiryAlerts: 1, errors: [] });
    const recipients = vi.mocked(sendPushToUserDevices).mock.calls.map((c) => c[0]);
    expect(recipients).toEqual([REP_A, REP_A]); // visits + products for A; B is muted
    // One inbox record per rep per batch, the muted rep included
    const records = vi.mocked(insertNotifications).mock.calls.map((c: any[]) => c[0][0]);
    expect(records.map((r) => [r.userId, r.metadata.kind])).toEqual([
      [REP_A, 'reminder'],
      [REP_B, 'reminder'],
      [REP_A, 'expiry'],
    ]);
    expect(records[0]).toMatchObject({ type: 'reminder', title: '2 upcoming visits', metadata: { screen: 'visits' } });
    expect(records[2]).toMatchObject({ type: 'reminder', metadata: { kind: 'expiry', screen: 'products', id: 'p1' } });
    expect(vi.mocked(sendPushToUserDevices).mock.calls[1][1]).toMatchObject({
      tag: 'medrep-product-expiry',
      data: { screen: 'products', id: 'p1', notificationId: 'n3' },
    });
    // B's visit is still marked, so it isn't retried tomorrow
    const marked = vi.mocked(markVisitsReminded).mock.calls.flatMap((c) => c[0]);
    expect(marked.sort()).toEqual(['v1', 'v2', 'v3']);
    expect(markProductsAlerted).toHaveBeenCalledWith(['p1'], NOW);
    expect(vi.mocked(mutedRepUserIds).mock.calls[0][0].sort()).toEqual([REP_A, REP_B]);
  });

  it('looks for visits from today through the next 24 hours', async () => {
    vi.mocked(visitsDueReminder).mockResolvedValue([]);
    vi.mocked(productsDueExpiryAlert).mockResolvedValue([]);
    await processMedrepReminders(NOW);
    const [from, to] = vi.mocked(visitsDueReminder).mock.calls[0];
    expect(from.toISOString()).toBe('2026-10-18T00:00:00.000Z');
    expect(to.toISOString()).toBe('2026-10-19T10:00:00.000Z');
    expect(sendPushToUserDevices).not.toHaveBeenCalled();
    expect(insertNotifications).not.toHaveBeenCalled();
  });
});
