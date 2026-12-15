import webpush from 'web-push';
import { Expo, ExpoPushMessage, ExpoPushTicket } from 'expo-server-sdk';
import type { PushCategory } from '@/lib/push-categories';
import { clearPushTokens, patientPushTokens, userPushTokens } from '@/lib/data/devices';
import type { NotificationPriority } from '@/lib/db/schema';
import { shouldDeliverPush } from '@/lib/notification-policy';
import { deletePushEndpoints, isActiveUser, patientFirstName, preferencesOfUsers, pushSubscriptionsFor } from '@/lib/data/notifications';

const expo = new Expo();

/** How long a mobile session lasts without the app opening: REFRESH_TOKEN_TTL_SECONDS (60 days). */
const MOBILE_SESSION_IDLE_MS = 60 * 24 * 60 * 60 * 1000;

let vapidConfigured = false;

function ensureVapidConfigured() {
  if (vapidConfigured) return;
  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) return;
  webpush.setVapidDetails('mailto:admin@myclinicsoftware.com', publicKey, privateKey);
  vapidConfigured = true;
}

export interface PushPayload {
  title: string;
  body: string;
  icon?: string;
  url?: string;
  tag?: string;
  /** Mobile app only: routing hints delivered in the Expo message's `data`. */
  data?: Record<string, string>;
  /** Decides whether quiet hours or a pause hold the push. Defaults to normal. */
  priority?: NotificationPriority;
}

/**
 * Who among these users shouldn't be interrupted by this push right now. If preferences can't
 * be read, nobody is held: a failed lookup must not swallow a clinical alert.
 */
async function usersHoldingPush(userIds: string[], priority?: NotificationPriority): Promise<Set<string>> {
  if (priority === 'urgent' || !userIds.length) return new Set();
  try {
    const rows = await preferencesOfUsers(userIds);
    const now = new Date();
    return new Set(rows.filter((row) => !shouldDeliverPush(row, priority, now)).map((row) => String(row.userId)));
  } catch (error) {
    console.error('[push] Could not read notification preferences; delivering anyway:', error);
    return new Set();
  }
}

/**
 * Send a push notification to all subscriptions for a given user, unless their quiet hours or
 * pause hold it. Silently removes expired/invalid subscriptions (410 Gone).
 */
export async function sendPushToUser(
  userId: string,
  payload: PushPayload,
  tenantId?: string
): Promise<void> {
  ensureVapidConfigured();
  if (!vapidConfigured) return;

  if ((await usersHoldingPush([userId], payload.priority)).has(userId)) return;

  const subscriptions = await pushSubscriptionsFor({ userId, tenantId });
  if (!subscriptions.length) return;

  const staleEndpoints: string[] = [];

  await Promise.allSettled(
    subscriptions.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          JSON.stringify(payload)
        );
      } catch (err: any) {
        if (err.statusCode === 410 || err.statusCode === 404) {
          staleEndpoints.push(sub.endpoint);
        }
      }
    })
  );

  if (staleEndpoints.length) {
    await deletePushEndpoints(staleEndpoints);
  }
}

/**
 * Send a push notification to a patient's registered mobile devices
 * (Expo push service, which abstracts FCM/APNs). This is the patient/mobile
 * counterpart to sendPushToUser, which only delivers browser web-push to
 * staff User records — patients don't have PushSubscription rows.
 *
 * Invalid/unregistered tokens (DeviceNotRegistered) are cleared so we stop
 * retrying them.
 *
 * A device signed in with a clinic-scoped session (MobileDevice.tenantId set) only receives
 * pushes about that clinic: pass `options.tenantId` (the record's clinic). Without it, only
 * unscoped devices are notified.
 *
 * Delivered to every device of the person (devices register under whichever of their linked
 * records they signed in with) and to their family managers' devices, whose copy names the
 * family member. `data.profileId` says whose profile the app must open: the family member's
 * record, or on the person's own devices the record that device signed in as (so a push about
 * yourself doesn't open under the family member you were looking at).
 */
export async function sendPushToPatientDevices(
  patientId: string,
  payload: PushPayload,
  options: { tenantId?: string | { toString(): string } | null } = {}
): Promise<{ sent: boolean }> {
  const tenantId = options.tenantId ? String(options.tenantId) : null;

  const { personRecordIds, guardianRecordIds } = await import('@/lib/patient-family');
  const { accountManagerRecordIds } = await import('@/lib/emcr/account');
  const [ownIds, guardianIds, accountManagerIds] = await Promise.all([
    personRecordIds(patientId).catch(() => []),
    guardianRecordIds(patientId, tenantId).catch(() => []),
    accountManagerRecordIds(patientId, tenantId).catch(() => []),
  ]);
  const own = ownIds.length ? ownIds : [patientId];
  const ownKeys = new Set(own.map(String));
  const managerMap = new Map([...guardianIds, ...accountManagerIds].map((id) => [String(id), id]));
  const managers = [...managerMap.values()].filter((id) => !ownKeys.has(String(id)));

  const category = pushCategoryForTag(payload.tag);
  const selfTokens = new Map<string, string[]>();
  for (const { token, patientId: signedInAs } of await patientPushTokens(own, tenantId, category)) {
    selfTokens.set(signedInAs, [...(selfTokens.get(signedInAs) ?? []), token]);
  }
  const self = { sent: false };
  for (const [signedInAs, tokens] of selfTokens) {
    const r = await sendToMobileDevices(tokens, { ...payload, data: { ...payload.data, profileId: signedInAs } });
    self.sent ||= r.sent;
  }
  if (!managers.length) return self;

  const memberFirstName = await patientFirstName(patientId);
  const family = await sendToMobileDevices(
    (await patientPushTokens(managers, tenantId, category)).map((d) => d.token),
    {
      ...payload,
      title: memberFirstName ? `${memberFirstName}: ${payload.title}` : payload.title,
      data: { ...payload.data, profileId: patientId },
    }
  );
  return { sent: self.sent || family.sent };
}

/**
 * Send a push notification to a staff user's registered mobile devices (today: medical
 * representatives signed in to the mobile app). Same Expo delivery as patients. A deactivated or
 * suspended account gets nothing: its phones may still be registered. Nor does a phone that
 * hasn't opened the app (which registers again on every launch) for as long as a refresh token
 * lives: its session has ended even if the sign-out never reached the server.
 *
 * `honorQuietHours` is opt-in: pass it only for a push with a copy in the person's feed. The
 * medical rep reminders are marked sent whether or not they go out and have no such copy, so
 * holding one would lose it.
 */
export async function sendPushToUserDevices(
  userId: string,
  payload: PushPayload,
  options: { honorQuietHours?: boolean } = {}
): Promise<{ sent: boolean }> {
  if (!(await isActiveUser(userId))) return { sent: false };
  if (options.honorQuietHours && (await usersHoldingPush([userId], payload.priority)).has(userId)) {
    return { sent: false };
  }
  const seenSince = new Date(Date.now() - MOBILE_SESSION_IDLE_MS);
  return sendToMobileDevices(await userPushTokens(userId, seenSince, pushCategoryForTag(payload.tag)), payload);
}

/**
 * The mutable category a push belongs to, from its tag (the same prefixes the app routes on).
 * Untagged or unknown pushes have no category and can't be muted per category.
 */
export function pushCategoryForTag(tag: string | undefined): PushCategory | null {
  if (!tag) return null;
  if (tag.startsWith('appointment-')) return 'appointments';
  if (tag.startsWith('lab-result-')) return 'labResults';
  if (tag.startsWith('queue-')) return 'queue';
  if (tag.startsWith('message-')) return 'messages';
  if (tag.startsWith('invoice-')) return 'billing';
  if (tag.startsWith('prescription-')) return 'prescriptions';
  if (tag.startsWith('followup-')) return 'followUps';
  return null;
}

/** Deliver to these Expo tokens (devices that muted the push's category are already left out). */
async function sendToMobileDevices(tokens: string[], payload: PushPayload): Promise<{ sent: boolean }> {
  const validTokens = [...new Set(tokens)].filter((token) => Expo.isExpoPushToken(token));
  if (!validTokens.length) return { sent: false };

  const messages: ExpoPushMessage[] = validTokens.map((token) => ({
    to: token,
    title: payload.title,
    body: payload.body,
    data: { ...payload.data, ...(payload.url ? { url: payload.url } : {}), tag: payload.tag },
  }));

  const chunks = expo.chunkPushNotifications(messages);
  const tickets: ExpoPushTicket[] = [];

  for (const chunk of chunks) {
    try {
      const ticketChunk = await expo.sendPushNotificationsAsync(chunk);
      tickets.push(...ticketChunk);
    } catch {
      // Network/transport failure for this chunk — skip, don't throw.
    }
  }

  const staleTokens: string[] = [];
  tickets.forEach((ticket, i) => {
    if (ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
      staleTokens.push(messages[i].to as string);
    }
  });

  if (staleTokens.length) {
    await clearPushTokens(staleTokens);
  }

  const sent = tickets.some((t) => t.status === 'ok');
  return { sent };
}

/**
 * Send a push notification to all subscriptions for a given tenant, leaving out anyone whose
 * quiet hours or pause hold it.
 */
export async function sendPushToTenant(
  tenantId: string,
  payload: PushPayload
): Promise<void> {
  ensureVapidConfigured();
  if (!vapidConfigured) return;

  const subscriptions = await pushSubscriptionsFor({ tenantId });

  if (!subscriptions.length) return;

  const held = await usersHoldingPush([...new Set(subscriptions.map((sub) => String(sub.userId)))], payload.priority);
  const staleEndpoints: string[] = [];

  await Promise.allSettled(
    subscriptions.filter((sub) => !held.has(String(sub.userId))).map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          JSON.stringify(payload)
        );
      } catch (err: any) {
        if (err.statusCode === 410 || err.statusCode === 404) {
          staleEndpoints.push(sub.endpoint);
        }
      }
    })
  );

  if (staleEndpoints.length) {
    await deletePushEndpoints(staleEndpoints);
  }
}
