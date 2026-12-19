import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

vi.mock('web-push', () => ({ default: { setVapidDetails: vi.fn(), sendNotification: vi.fn() } }));
vi.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken = () => true;
    chunkPushNotifications = (m: unknown[]) => [m];
    sendPushNotificationsAsync = vi.fn().mockResolvedValue([{ status: 'ok' }]);
  },
}));
vi.mock('@/lib/data/devices', () => ({ patientPushTokens: vi.fn(), userPushTokens: vi.fn(), clearPushTokens: vi.fn() }));
// The rep's account is active (lib/push-notifications sends nothing to a deactivated one).
vi.mock('@/lib/data/notifications', () => ({
  pushSubscriptionsFor: vi.fn(),
  deletePushEndpoints: vi.fn(),
  preferencesOfUsers: vi.fn(),
  isActiveUser: vi.fn().mockResolvedValue(true),
  patientFirstName: vi.fn().mockResolvedValue(null),
}));

import webpush from 'web-push';
import { userPushTokens } from '@/lib/data/devices';
import { preferencesOfUsers, pushSubscriptionsFor } from '@/lib/data/notifications';
import { sendPushToTenant, sendPushToUser, sendPushToUserDevices } from '@/lib/push-notifications';

const TENANT = '64b000000000000000000010';
const QUIET = '64b000000000000000000001';
const AWAKE = '64b000000000000000000002';

const paused = (userId: string) => ({ userId, pausedUntil: new Date(Date.now() + 3_600_000) });
const subscription = (userId: string) => ({ userId, endpoint: `https://push.test/${userId}`, keys: { p256dh: 'p', auth: 'a' } });

const preferences = (rows: unknown[]) => vi.mocked(preferencesOfUsers).mockResolvedValue(rows as any);
const subscriptions = (rows: unknown[]) => vi.mocked(pushSubscriptionsFor).mockResolvedValue(rows as any);

const sentTo = () => vi.mocked(webpush.sendNotification).mock.calls.map(([sub]) => sub.endpoint);

beforeAll(() => {
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = 'public';
  process.env.VAPID_PRIVATE_KEY = 'private';
});

beforeEach(() => {
  vi.mocked(webpush.sendNotification).mockReset().mockResolvedValue({} as any);
  vi.mocked(preferencesOfUsers).mockReset();
  vi.mocked(userPushTokens).mockReset().mockResolvedValue(['ExponentPushToken[x]']);
  preferences([]);
  subscriptions([subscription(QUIET)]);
});

describe('sendPushToUser', () => {
  it('holds a normal push for someone who paused', async () => {
    preferences([paused(QUIET)]);
    await sendPushToUser(QUIET, { title: 't', body: 'b' });
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it('delivers to someone with no preferences', async () => {
    await sendPushToUser(QUIET, { title: 't', body: 'b' });
    expect(sentTo()).toEqual([`https://push.test/${QUIET}`]);
  });

  it('delivers urgent without reading preferences', async () => {
    preferences([paused(QUIET)]);
    await sendPushToUser(QUIET, { title: 't', body: 'b', priority: 'urgent' });
    expect(preferencesOfUsers).not.toHaveBeenCalled();
    expect(sentTo()).toHaveLength(1);
  });

  it('delivers when preferences cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(preferencesOfUsers).mockRejectedValue(new Error('database down'));
    await sendPushToUser(QUIET, { title: 't', body: 'b' });
    expect(sentTo()).toHaveLength(1);
    log.mockRestore();
  });

  it('sends the priority so the browser can keep an urgent alert on screen', async () => {
    await sendPushToUser(QUIET, { title: 't', body: 'b', priority: 'urgent' });
    expect(JSON.parse(vi.mocked(webpush.sendNotification).mock.calls[0][1] as string).priority).toBe('urgent');
  });
});

describe('sendPushToTenant', () => {
  it('leaves out only the people holding pushes', async () => {
    subscriptions([subscription(QUIET), subscription(AWAKE)]);
    preferences([paused(QUIET)]);
    await sendPushToTenant(TENANT, { title: 't', body: 'b' });
    expect(sentTo()).toEqual([`https://push.test/${AWAKE}`]);
  });
});

describe('sendPushToUserDevices', () => {
  it('holds a feed push that asks to honor quiet hours', async () => {
    preferences([paused(QUIET)]);
    expect(await sendPushToUserDevices(QUIET, { title: 't', body: 'b' }, { honorQuietHours: true })).toEqual({ sent: false });
    expect(userPushTokens).not.toHaveBeenCalled();
  });

  it('never holds a one-shot reminder, which has no copy in the feed', async () => {
    preferences([paused(QUIET)]);
    await sendPushToUserDevices(QUIET, { title: 't', body: 'b', tag: 'medrep-visit' });
    expect(preferencesOfUsers).not.toHaveBeenCalled();
    expect(userPushTokens).toHaveBeenCalled();
  });
});
