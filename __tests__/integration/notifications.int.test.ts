import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {
    throw new Error('outside a request');
  },
}));
// Pushes are not under test here.
vi.mock('@/lib/push-notifications', () => ({
  sendPushToUser: vi.fn(async () => {}),
  sendPushToUserDevices: vi.fn(async () => ({ sent: false })),
  sendPushToPatientDevices: vi.fn(async () => ({ sent: false })),
}));

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { notificationPreferences, notifications, patients, patientTenants, pushSubscriptions, roles, tenants, users } from '@/lib/db/schema';
import {
  activeStaffIds,
  clinicColleagues,
  clinicPatientActive,
  countOwnNotifications,
  deleteOldNotifications,
  deleteOwnNotification,
  getNotificationPreferences,
  getOwnNotification,
  insertNotifications,
  listOwnNotifications,
  listPatientMessages,
  markOwnNotificationsRead,
  preferencesOfUsers,
  pushSubscriptionsFor,
  removePushSubscriptions,
  saveNotificationPreferences,
  savePushSubscription,
  setOwnNotificationRead,
  unreadNotificationsByType,
} from '@/lib/data/notifications';
import { notifyPatients, notifyStaff } from '@/lib/notify';
import { notifyRep } from '@/lib/rep-notify';
import { resetDb } from './db';

const db = () => getDb();
const DAY = 86_400_000;

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: `${subdomain} clinic`, subdomain, email: `${subdomain}@clinic.ph` });
  return id;
}

async function role(tenantId: string | null, name: 'admin' | 'doctor' | 'nurse' | 'medical-representative') {
  const [found] = await db()
    .select()
    .from(roles)
    .where(and(tenantId ? eq(roles.tenantId, tenantId) : undefined, eq(roles.name, name)));
  if (found && (found.tenantId ?? null) === tenantId) return found.id;
  const id = newId();
  await db().insert(roles).values({ id, name, displayName: name, tenantId });
  return id;
}

async function user(tenantId: string | null, roleName: 'admin' | 'doctor' | 'nurse' | 'medical-representative', name: string, status: 'active' | 'inactive' = 'active') {
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: await role(tenantId, roleName), name, email: `${id}@x.dev`, password: 'x', status });
  return id;
}

async function patient(clinics: string[], active = true) {
  const id = newId();
  await db().insert(patients).values({ id, firstName: 'Ana', lastName: 'Reyes', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', phone: '09171234567', active });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

const note = (userId: string, tenantId: string | null, extra: Partial<typeof notifications.$inferInsert> = {}) => ({
  userId,
  tenantId,
  type: 'system' as const,
  title: 'Hello',
  message: 'World',
  read: false,
  ...extra,
});

beforeEach(resetDb);
afterAll(closeDb);

describe('own notifications', () => {
  it('scopes to the user and clinic, leaves out expired ones, and pages newest first', async () => {
    const a = await tenant('alpha');
    const b = await tenant('beta');
    const me = await user(a, 'doctor', 'Me');
    const other = await user(a, 'nurse', 'Other');
    const [old, , mine] = await insertNotifications([
      note(me, a, { title: 'old', type: 'lab_result' }),
      note(me, a, { title: 'expired', expiresAt: new Date(Date.now() - 60_000) }),
      note(me, a, { title: 'new', type: 'message' }),
      note(me, b, { title: 'other clinic' }),
      note(other, a, { title: 'not mine' }),
    ]);
    await db().update(notifications).set({ createdAt: new Date(Date.now() - DAY) }).where(eq(notifications.id, old));

    const owner = { userId: me, tenantId: a };
    expect((await listOwnNotifications(owner, { limit: 10 })).map((n) => n.title)).toEqual(['new', 'old']);
    expect((await listOwnNotifications(owner, { limit: 10, types: ['lab_result'] })).map((n) => n.title)).toEqual(['old']);
    expect((await listOwnNotifications(owner, { limit: 10, before: new Date(Date.now() - 3600_000) })).map((n) => n.title)).toEqual(['old']);
    expect((await listOwnNotifications(owner, { limit: 1, offset: 1 })).map((n) => n.title)).toEqual(['old']);
    expect(await countOwnNotifications(owner, { read: false })).toBe(2);
    expect(await unreadNotificationsByType(owner)).toEqual(expect.arrayContaining([{ type: 'lab_result', n: 1 }, { type: 'message', n: 1 }]));
    expect(await getOwnNotification({ userId: other, tenantId: a }, mine)).toBeNull();
    // Any clinic (the rep inbox): this clinic's and the other's.
    expect(await countOwnNotifications({ userId: me })).toBe(3);
  });

  it('marks read keeping the first read time, unread clears it, and deletes only its own', async () => {
    const a = await tenant('alpha');
    const me = await user(a, 'doctor', 'Me');
    const other = await user(a, 'nurse', 'Other');
    const [id] = await insertNotifications([note(me, a)]);
    const owner = { userId: me, tenantId: a };

    const first = await setOwnNotificationRead(owner, id, true);
    expect(first?.read).toBe(true);
    expect(first?.readAt).toBeInstanceOf(Date);
    const again = await setOwnNotificationRead(owner, id, true);
    expect(again?.readAt?.getTime()).toBe(first?.readAt?.getTime());
    const unread = await setOwnNotificationRead(owner, id, false);
    expect(unread).toMatchObject({ read: false, readAt: null });

    expect(await setOwnNotificationRead({ userId: other, tenantId: a }, id, true)).toBeNull();
    expect(await deleteOwnNotification({ userId: other, tenantId: a }, id)).toBe(false);
    expect(await deleteOwnNotification(owner, id)).toBe(true);
    expect(await getOwnNotification(owner, id)).toBeNull();
  });

  it('marks all, a group’s types, or chosen ids read', async () => {
    const a = await tenant('alpha');
    const me = await user(a, 'doctor', 'Me');
    const owner = { userId: me, tenantId: a };
    const [lab, msg, sys] = await insertNotifications([note(me, a, { type: 'lab_result' }), note(me, a, { type: 'message' }), note(me, a)]);

    expect(await markOwnNotificationsRead(owner, { types: ['lab_result'] })).toBe(1);
    expect(await markOwnNotificationsRead(owner, { ids: [msg, 'nope', msg] })).toBe(1);
    expect(await markOwnNotificationsRead(owner)).toBe(1);
    expect(await countOwnNotifications(owner, { read: false })).toBe(0);
    expect([lab, sys]).toHaveLength(2);
  });

  it('cleanup deletes old read, older unread and expired ones', async () => {
    const a = await tenant('alpha');
    const me = await user(a, 'doctor', 'Me');
    const ids = await insertNotifications([
      note(me, a, { title: 'read 40d', read: true }),
      note(me, a, { title: 'unread 40d' }),
      note(me, a, { title: 'unread 100d' }),
      note(me, a, { title: 'expired', expiresAt: new Date(Date.now() - 60_000) }),
      note(me, a, { title: 'fresh' }),
    ]);
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    await db().update(notifications).set({ createdAt: ago(40) }).where(eq(notifications.id, ids[0]));
    await db().update(notifications).set({ createdAt: ago(40) }).where(eq(notifications.id, ids[1]));
    await db().update(notifications).set({ createdAt: ago(100) }).where(eq(notifications.id, ids[2]));

    expect(await deleteOldNotifications(ago(30), ago(90))).toBe(3);
    const left = await db().select({ title: notifications.title }).from(notifications);
    expect(left.map((r) => r.title).sort()).toEqual(['fresh', 'unread 40d']);
  });

  it('goes with the user when the user is deleted', async () => {
    const a = await tenant('alpha');
    const me = await user(a, 'doctor', 'Me');
    await insertNotifications([note(me, a)]);
    await saveNotificationPreferences(me, { pausedUntil: null });
    await savePushSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'p', auth: 'a' }, userId: me, tenantId: a });
    await db().delete(users).where(eq(users.id, me));
    expect(await db().select().from(notifications)).toHaveLength(0);
    expect(await db().select().from(notificationPreferences)).toHaveLength(0);
    expect(await db().select().from(pushSubscriptions)).toHaveLength(0);
  });
});

describe('who to notify', () => {
  it('finds active clinic staff by id, role or all, and reps without a clinic by id only', async () => {
    const a = await tenant('alpha');
    const b = await tenant('beta');
    const doc = await user(a, 'doctor', 'Doc');
    const nurse = await user(a, 'nurse', 'Nurse');
    const gone = await user(a, 'nurse', 'Gone', 'inactive');
    const elsewhere = await user(b, 'doctor', 'Elsewhere');
    const rep = await user(null, 'medical-representative', 'Rep');

    expect((await activeStaffIds(a, { roles: ['nurse'] }, 500)).sort()).toEqual([nurse]);
    expect((await activeStaffIds(a, { userIds: [doc, elsewhere, gone, 'x'] }, 500)).sort()).toEqual([doc]);
    expect((await activeStaffIds(a, { allStaff: true }, 500)).sort()).toEqual([doc, nurse].sort());
    expect(await activeStaffIds(a, {}, 500)).toEqual([]);
    expect(await activeStaffIds(null, { userIds: [rep, doc], allStaff: true }, 500)).toEqual([rep]);

    const colleagues = await clinicColleagues(a, doc, 500);
    expect(colleagues).toEqual([{ id: nurse, name: 'Nurse', email: `${nurse}@x.dev`, role: 'nurse', roleLabel: 'nurse' }]);
  });

  it('notifyStaff writes one per recipient with the batch id and the sender', async () => {
    const a = await tenant('alpha');
    const doc = await user(a, 'doctor', 'Doc');
    const nurse = await user(a, 'nurse', 'Nurse');
    const r = await notifyStaff({
      tenantId: a,
      audience: { allStaff: true },
      type: 'message',
      title: 'Room 2',
      message: 'Needs cleaning',
      sender: { kind: 'staff', userId: doc, name: 'Doc' },
      excludeUserId: doc,
      push: false,
    });
    expect(r.recipients).toBe(1);
    const [row] = await db().select().from(notifications);
    expect(row).toMatchObject({ id: r.notificationIds[0], userId: nurse, tenantId: a, type: 'message', priority: 'normal', read: false, sender: { kind: 'staff', userId: doc, name: 'Doc' } });
    expect(row.metadata).toEqual({ batchId: r.batchId });
  });

  it('notifyRep stores a tenant-less inbox record that expires in 90 days', async () => {
    const rep = await user(null, 'medical-representative', 'Rep');
    const r = await notifyRep({ userId: rep, notificationsEnabled: false }, { kind: 'visit', title: 'Visit approved', body: 'OK', screen: 'visits', id: 'v1' });
    expect(r.notificationId).toBeTruthy();
    const [row] = await db().select().from(notifications);
    expect(row).toMatchObject({ userId: rep, tenantId: null, type: 'visit', metadata: { kind: 'visit', screen: 'visits', id: 'v1' } });
    expect(row.expiresAt!.getTime() - Date.now()).toBeGreaterThan(89 * DAY);
    expect(await countOwnNotifications({ userId: rep }, { read: false })).toBe(1);
  });
});

describe('preferences and push subscriptions', () => {
  it('saves only the fields given and reads them back', async () => {
    const a = await tenant('alpha');
    const me = await user(a, 'doctor', 'Me');
    expect(await getNotificationPreferences(me)).toBeNull();

    const quiet = { enabled: true, start: '21:00', end: '06:00', timezone: 'Asia/Manila' };
    expect(await saveNotificationPreferences(me, { quietHours: quiet })).toEqual({ pausedUntil: null, quietHours: quiet });
    const until = new Date(Date.now() + 3600_000);
    const after = await saveNotificationPreferences(me, { pausedUntil: until });
    expect(after.quietHours).toEqual(quiet);
    expect(after.pausedUntil?.getTime()).toBe(until.getTime());
    expect(await preferencesOfUsers([me, 'x'])).toHaveLength(1);
  });

  it('keeps one row per endpoint, moving it to whoever subscribed last, and keeps the user agent', async () => {
    const a = await tenant('alpha');
    const me = await user(a, 'doctor', 'Me');
    const other = await user(a, 'nurse', 'Other');
    const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
    await savePushSubscription({ endpoint, keys: { p256dh: 'p', auth: 'a' }, userId: me, tenantId: a, userAgent: 'Chrome' });
    await savePushSubscription({ endpoint, keys: { p256dh: 'p2', auth: 'a2' }, userId: other, tenantId: null });

    const [row] = await db().select().from(pushSubscriptions);
    expect(row).toMatchObject({ userId: other, tenantId: null, userAgent: 'Chrome', keys: { p256dh: 'p2', auth: 'a2' } });
    expect(await pushSubscriptionsFor({ userId: me })).toHaveLength(0);
    expect(await pushSubscriptionsFor({ userId: other })).toHaveLength(1);
    expect(await pushSubscriptionsFor({ tenantId: a })).toHaveLength(0);

    await removePushSubscriptions(me, endpoint);
    expect(await db().select().from(pushSubscriptions)).toHaveLength(1);
    await removePushSubscriptions(other);
    expect(await db().select().from(pushSubscriptions)).toHaveLength(0);
  });
});

describe('messages to patients', () => {
  it('writes only to active patients of the clinic and lists them for staff', async () => {
    const a = await tenant('alpha');
    const b = await tenant('beta');
    const doc = await user(a, 'doctor', 'Doc');
    const mine = await patient([a]);
    const inactive = await patient([a], false);
    const theirs = await patient([b]);

    const r = await notifyPatients({
      tenantId: a,
      patientIds: [mine, inactive, theirs, 'x'],
      title: 'Follow-up',
      message: 'Come in fasting.',
      sender: { kind: 'staff', userId: doc, name: 'Dr. Doc', role: 'doctor' },
      push: false,
    });
    expect(r.recipients).toBe(1);
    const list = await listPatientMessages(a, mine, 50);
    expect(list).toEqual([
      expect.objectContaining({ id: r.messageIds[0], kind: 'message', title: 'Follow-up', sender: { kind: 'staff', userId: doc, name: 'Dr. Doc', role: 'doctor' } }),
    ]);
    expect(await listPatientMessages(b, mine, 50)).toEqual([]);

    expect(await clinicPatientActive(a, mine)).toBe(true);
    expect(await clinicPatientActive(a, inactive)).toBe(false);
    expect(await clinicPatientActive(a, theirs)).toBeNull();
  });
});
