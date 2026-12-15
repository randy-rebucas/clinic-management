import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('web-push', () => ({ default: { setVapidDetails: vi.fn(), sendNotification: vi.fn() } }));
const { sendPushes } = vi.hoisted(() => ({ sendPushes: vi.fn() }));
vi.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken = () => true;
    chunkPushNotifications = (m: unknown[]) => [m];
    sendPushNotificationsAsync = sendPushes;
  },
}));
vi.mock('@/lib/data/notifications', () => ({
  pushSubscriptionsFor: vi.fn().mockResolvedValue([]),
  deletePushEndpoints: vi.fn(),
  preferencesOfUsers: vi.fn().mockResolvedValue([]),
  isActiveUser: vi.fn().mockResolvedValue(true),
  patientFirstName: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/data/devices', () => ({ patientPushTokens: vi.fn(), userPushTokens: vi.fn(), clearPushTokens: vi.fn() }));
vi.mock('@/lib/emcr/account', () => ({ accountManagerRecordIds: vi.fn().mockResolvedValue([]) }));
vi.mock('@/lib/patient-family', () => ({
  personRecordIds: vi.fn().mockResolvedValue([]),
  guardianRecordIds: vi.fn().mockResolvedValue([]),
}));

import { patientPushTokens } from '@/lib/data/devices';
import { guardianRecordIds, personRecordIds } from '@/lib/patient-family';
import { pushCategoryForTag, sendPushToPatientDevices } from '@/lib/push-notifications';

const PATIENT = '64b000000000000000000001';

describe('pushCategoryForTag', () => {
  it('maps each patient push tag to its category', () => {
    expect(pushCategoryForTag('appointment-confirm-123')).toBe('appointments');
    expect(pushCategoryForTag('lab-result-123')).toBe('labResults');
    expect(pushCategoryForTag('queue-123')).toBe('queue');
    expect(pushCategoryForTag('message-123')).toBe('messages');
    expect(pushCategoryForTag('appointment-reminder-123')).toBe('appointments');
    expect(pushCategoryForTag('invoice-123')).toBe('billing');
    expect(pushCategoryForTag('prescription-refill-123')).toBe('prescriptions');
    expect(pushCategoryForTag('followup-123')).toBe('followUps');
  });

  it('has no category for untagged or unknown pushes', () => {
    expect(pushCategoryForTag(undefined)).toBeNull();
    expect(pushCategoryForTag('broadcast-1')).toBeNull();
  });
});

describe('sendPushToPatientDevices preferences', () => {
  beforeEach(() => {
    vi.mocked(patientPushTokens).mockReset().mockResolvedValue([]);
  });

  it('skips devices that muted the push category', async () => {
    await sendPushToPatientDevices(PATIENT, { title: 'Result', body: 'Ready', tag: 'lab-result-1' });
    expect(patientPushTokens).toHaveBeenCalledWith([PATIENT], null, 'labResults');
  });

  it('does not filter on preferences for uncategorized pushes', async () => {
    await sendPushToPatientDevices(PATIENT, { title: 'Hello', body: 'Hi' }, { tenantId: '64b000000000000000000010' });
    expect(patientPushTokens).toHaveBeenCalledWith([PATIENT], '64b000000000000000000010', null);
  });
});

describe('sendPushToPatientDevices profile', () => {
  const OTHER_RECORD = '64b000000000000000000002';
  const PARENT = '64b000000000000000000003';

  it('names the profile to open: the signed-in record on own devices, the family member on a manager’s', async () => {
    sendPushes.mockReset().mockResolvedValue([{ status: 'ok' }]);
    vi.mocked(personRecordIds).mockResolvedValueOnce([PATIENT, OTHER_RECORD]);
    vi.mocked(guardianRecordIds).mockResolvedValueOnce([PARENT]);
    vi.mocked(patientPushTokens)
      .mockReset()
      .mockResolvedValueOnce([
        { token: 'own', patientId: PATIENT },
        { token: 'own-other-clinic', patientId: OTHER_RECORD },
      ])
      .mockResolvedValueOnce([{ token: 'parent', patientId: PARENT }]);

    expect(await sendPushToPatientDevices(PATIENT, { title: 'Result', body: 'Ready', data: { id: 'x' } })).toEqual({ sent: true });

    const sent = sendPushes.mock.calls.flatMap(([messages]) => messages as { to: string; data: Record<string, string> }[]);
    expect(Object.fromEntries(sent.map((m) => [m.to, m.data.profileId]))).toEqual({
      own: PATIENT,
      'own-other-clinic': OTHER_RECORD,
      parent: PATIENT,
    });
    expect(sent.every((m) => m.data.id === 'x')).toBe(true);
  });
});
