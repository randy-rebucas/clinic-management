import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => fn() }));
vi.mock('@/lib/data/notifications', () => ({
  activeStaffIds: vi.fn(),
  insertNotifications: vi.fn(async (rows: unknown[]) => rows.map((_, i) => `n${i + 1}`)),
  activeClinicPatientIds: vi.fn(),
  insertPatientMessages: vi.fn(),
}));
vi.mock('@/lib/push-notifications', () => ({
  sendPushToUser: vi.fn().mockResolvedValue(undefined),
  sendPushToUserDevices: vi.fn().mockResolvedValue({ sent: true }),
  sendPushToPatientDevices: vi.fn().mockResolvedValue({ sent: true }),
}));

import { activeClinicPatientIds, activeStaffIds, insertNotifications, insertPatientMessages } from '@/lib/data/notifications';
import { sendPushToUser, sendPushToUserDevices, sendPushToPatientDevices } from '@/lib/push-notifications';
import { notifyStaff, notifyPatients, resolveStaffAudience, MAX_STAFF_RECIPIENTS, MAX_PATIENT_RECIPIENTS } from '@/lib/notify';

const TENANT = '507f1f77bcf86cd799439011';
const U1 = '507f1f77bcf86cd799439021';
const U2 = '507f1f77bcf86cd799439022';
const ME = '507f1f77bcf86cd799439023';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('resolveStaffAudience', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks for the clinic’s active staff in the audience, bounded, and drops repeats', async () => {
    vi.mocked(activeStaffIds).mockResolvedValue([U1, U2, U1]);
    const audience = { userIds: [U1], roles: ['doctor'] };
    expect(await resolveStaffAudience(TENANT, audience)).toEqual([U1, U2]);
    expect(activeStaffIds).toHaveBeenCalledWith(TENANT, audience, MAX_STAFF_RECIPIENTS);
  });

  it('passes a missing clinic on (medical reps by id only)', async () => {
    vi.mocked(activeStaffIds).mockResolvedValue([U1]);
    expect(await resolveStaffAudience(null, { userIds: [U1] })).toEqual([U1]);
    expect(vi.mocked(activeStaffIds).mock.calls[0][0]).toBeNull();
  });
});

describe('notifyStaff', () => {
  beforeEach(() => vi.clearAllMocks());

  it('writes one notification per person with the sender, leaves the sender out, and pushes', async () => {
    vi.mocked(activeStaffIds).mockResolvedValue([U1, ME]);
    const r = await notifyStaff({
      tenantId: TENANT,
      audience: { allStaff: true },
      type: 'message',
      title: 'Staff meeting',
      message: '3pm today',
      sender: { kind: 'staff', userId: ME, name: 'Dr. Reyes' },
      excludeUserId: ME,
    });
    expect(r).toMatchObject({ recipients: 1, notificationIds: ['n1'] });
    const rows = vi.mocked(insertNotifications).mock.calls[0][0] as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: U1, tenantId: TENANT, type: 'message', title: 'Staff meeting', read: false, sender: { kind: 'staff', name: 'Dr. Reyes', userId: ME } });
    expect(rows[0].metadata.batchId).toBe(r.batchId);
    await flush();
    expect(sendPushToUser).toHaveBeenCalledWith(U1, expect.objectContaining({ title: 'Staff meeting' }), TENANT);
  });

  it('writes nothing when nobody is left', async () => {
    vi.mocked(activeStaffIds).mockResolvedValue([ME]);
    const r = await notifyStaff({ tenantId: TENANT, audience: { userIds: [ME] }, type: 'message', title: 't', message: 'm', sender: { kind: 'system' }, excludeUserId: ME });
    expect(r.recipients).toBe(0);
    expect(insertNotifications).not.toHaveBeenCalled();
  });

  it('passes the priority on and honors quiet hours on both browsers and devices', async () => {
    vi.mocked(activeStaffIds).mockResolvedValue([U1]);
    await notifyStaff({ tenantId: TENANT, audience: { userIds: [U1] }, type: 'lab_result', title: 't', message: 'm', priority: 'urgent', sender: { kind: 'system' } });
    await flush();
    expect(sendPushToUser).toHaveBeenCalledWith(U1, expect.objectContaining({ priority: 'urgent' }), TENANT);
    expect(sendPushToUserDevices).toHaveBeenCalledWith(U1, expect.objectContaining({ priority: 'urgent' }), { honorQuietHours: true });
  });

  it('does not push low-priority notices', async () => {
    vi.mocked(activeStaffIds).mockResolvedValue([U1]);
    await notifyStaff({ tenantId: TENANT, audience: { userIds: [U1] }, type: 'system', title: 't', message: 'm', priority: 'low', sender: { kind: 'system' } });
    await flush();
    expect(sendPushToUser).not.toHaveBeenCalled();
  });
});

describe('notifyPatients', () => {
  beforeEach(() => vi.clearAllMocks());

  it('only messages active patients of this clinic and pushes each a copy', async () => {
    vi.mocked(activeClinicPatientIds).mockResolvedValue([U1]);
    vi.mocked(insertPatientMessages).mockResolvedValue([{ id: 'm1', patientId: U1 }]);
    const r = await notifyPatients({ tenantId: TENANT, patientIds: [U1, U2], title: 'Hi', message: 'Body', sender: { kind: 'staff', name: 'Dr. Reyes' } });
    expect(r).toMatchObject({ recipients: 1, messageIds: ['m1'] });
    expect(activeClinicPatientIds).toHaveBeenCalledWith(TENANT, [U1, U2], MAX_PATIENT_RECIPIENTS);
    expect(vi.mocked(insertPatientMessages).mock.calls[0][1]).toEqual([U1]);
    expect(vi.mocked(insertPatientMessages).mock.calls[0][2]).toMatchObject({ kind: 'message', title: 'Hi', sender: { kind: 'staff', name: 'Dr. Reyes' } });
    await flush();
    expect(sendPushToPatientDevices).toHaveBeenCalledWith(U1, expect.objectContaining({ tag: 'message-m1' }), { tenantId: TENANT });
  });

  it('writes nothing when none of them is the clinic’s', async () => {
    vi.mocked(activeClinicPatientIds).mockResolvedValue([]);
    const r = await notifyPatients({ tenantId: TENANT, patientIds: [U2], title: 'Hi', message: 'Body', sender: { kind: 'clinic' } });
    expect(r.recipients).toBe(0);
    expect(insertPatientMessages).not.toHaveBeenCalled();
  });
});
