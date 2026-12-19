import 'server-only';

import { and, asc, count, desc, eq, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import {
  notificationPreferences,
  notifications,
  patientMessages,
  patients,
  patientTenants,
  pushSubscriptions,
  roles,
  users,
  type PatientMessageSender,
  type QuietHours,
} from '@/lib/db/schema';

/**
 * Staff in-app notifications (`notifications`), their delivery preferences
 * (`notification_preferences`), browser push subscriptions (`push_subscriptions`) and the
 * messages a clinic sends to patients (`patient_messages`). Replaces models/Notification,
 * NotificationPreference, PushSubscription and PatientMessage.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);
const hexes = (ids: readonly unknown[]) => [...new Set(ids.map(hex).filter((id): id is string => !!id))];

export type NotificationRow = typeof notifications.$inferSelect;
export type NotificationInsert = typeof notifications.$inferInsert;
export type NotificationType = NotificationRow['type'];
export type NotificationPriority = NonNullable<NotificationRow['priority']>;

// ---------------------------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------------------------

/**
 * Whose notifications: one user's, in one clinic (`tenantId`), only those with no clinic
 * (`null`, medical representatives), or in any clinic (`undefined`, the rep inbox).
 */
export type NotificationOwner = { userId: string; tenantId?: string | null };

/** Not expired: no expiry, or one still ahead. Expired rows wait for the cleanup cron. */
const notExpired = (now: Date = new Date()) => or(isNull(notifications.expiresAt), sql`${notifications.expiresAt} > ${now.toISOString()}::timestamptz`)!;

function ownWhere(owner: NotificationOwner, now?: Date): SQL {
  const conds: SQL[] = [eq(notifications.userId, hex(owner.userId) ?? ''), notExpired(now)];
  if (owner.tenantId === null) conds.push(isNull(notifications.tenantId));
  else if (owner.tenantId !== undefined) conds.push(eq(notifications.tenantId, hex(owner.tenantId) ?? ''));
  return and(...conds)!;
}

/** A notification as the Mongo routes returned it (`_id`, `user`). */
export function notificationDoc(row: NotificationRow) {
  const { id, userId, ...rest } = row;
  return { _id: id, user: userId, ...rest };
}

/** The list projection: no recipient, clinic, metadata or sender id. */
export function notificationListItem(row: NotificationRow) {
  return {
    _id: row.id,
    type: row.type,
    priority: row.priority,
    title: row.title,
    message: row.message,
    relatedEntity: row.relatedEntity ?? undefined,
    actionUrl: row.actionUrl ?? undefined,
    read: row.read,
    readAt: row.readAt ?? undefined,
    sender: row.sender ? { kind: row.sender.kind, name: row.sender.name } : undefined,
    createdAt: row.createdAt,
  };
}

/** Write notifications; returns their ids in order. Sender ids that aren't ids are dropped. */
export async function insertNotifications(
  rows: (Omit<NotificationInsert, 'id'> & { id?: string })[],
  db: DbOrTx = getDb()
): Promise<string[]> {
  if (!rows.length) return [];
  const values = rows.map((r) => {
    const sender = r.sender ? { ...r.sender, userId: hex(r.sender.userId) ?? undefined } : r.sender;
    if (sender && sender.name && sender.name.length > 200) sender.name = sender.name.slice(0, 200);
    return { ...r, id: r.id ?? newId(), sender };
  });
  const written = await db.insert(notifications).values(values).returning({ id: notifications.id });
  return written.map((w) => w.id);
}

export async function listOwnNotifications(
  owner: NotificationOwner,
  opts: { read?: boolean; types?: readonly string[]; before?: Date; limit: number; offset?: number },
  db: DbOrTx = getDb()
): Promise<NotificationRow[]> {
  const conds: SQL[] = [ownWhere(owner)];
  if (opts.read !== undefined) conds.push(eq(notifications.read, opts.read));
  if (opts.types) conds.push(inArray(notifications.type, opts.types as NotificationType[]));
  if (opts.before) conds.push(lt(notifications.createdAt, opts.before));
  return db
    .select()
    .from(notifications)
    .where(and(...conds))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .offset(opts.offset ?? 0)
    .limit(opts.limit);
}

export async function countOwnNotifications(owner: NotificationOwner, opts: { read?: boolean } = {}, db: DbOrTx = getDb()): Promise<number> {
  const conds: SQL[] = [ownWhere(owner)];
  if (opts.read !== undefined) conds.push(eq(notifications.read, opts.read));
  const [row] = await db.select({ n: count() }).from(notifications).where(and(...conds));
  return row?.n ?? 0;
}

/** Unread notifications per type. */
export async function unreadNotificationsByType(owner: NotificationOwner, db: DbOrTx = getDb()): Promise<{ type: string; n: number }[]> {
  return db
    .select({ type: notifications.type, n: count() })
    .from(notifications)
    .where(and(ownWhere(owner), eq(notifications.read, false)))
    .groupBy(notifications.type);
}

export async function getOwnNotification(owner: NotificationOwner, id: string, db: DbOrTx = getDb()): Promise<NotificationRow | null> {
  const nid = hex(id);
  if (!nid) return null;
  const [row] = await db.select().from(notifications).where(and(ownWhere(owner), eq(notifications.id, nid))).limit(1);
  return row ?? null;
}

/** Mark one read or unread. Marking read again keeps the first read time. */
export async function setOwnNotificationRead(owner: NotificationOwner, id: string, read: boolean, db: DbOrTx = getDb()): Promise<NotificationRow | null> {
  const nid = hex(id);
  if (!nid) return null;
  const [row] = await db
    .update(notifications)
    .set({
      read,
      readAt: read ? sql`case when ${notifications.read} then ${notifications.readAt} else now() end` : null,
    })
    .where(and(ownWhere(owner), eq(notifications.id, nid)))
    .returning();
  return row ?? null;
}

export async function deleteOwnNotification(owner: NotificationOwner, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  const nid = hex(id);
  if (!nid) return false;
  const gone = await db.delete(notifications).where(and(ownWhere(owner), eq(notifications.id, nid))).returning({ id: notifications.id });
  return gone.length > 0;
}

/** Mark unread ones read: all, those of some types, or those with these ids. Returns how many. */
export async function markOwnNotificationsRead(
  owner: NotificationOwner,
  only: { types?: readonly string[]; ids?: readonly string[] } = {},
  db: DbOrTx = getDb()
): Promise<number> {
  const conds: SQL[] = [ownWhere(owner), eq(notifications.read, false)];
  if (only.types) conds.push(inArray(notifications.type, only.types as NotificationType[]));
  if (only.ids) {
    const ids = hexes(only.ids);
    if (!ids.length) return 0;
    conds.push(inArray(notifications.id, ids));
  }
  const done = await db
    .update(notifications)
    .set({ read: true, readAt: new Date() })
    .where(and(...conds))
    .returning({ id: notifications.id });
  return done.length;
}

/**
 * The cleanup cron: read ones older than `readBefore`, unread ones older than `unreadBefore`,
 * and every expired one (the Mongo TTL index did that). Returns how many were deleted.
 */
export async function deleteOldNotifications(readBefore: Date, unreadBefore: Date, now: Date = new Date(), db: DbOrTx = getDb()): Promise<number> {
  const gone = await db
    .delete(notifications)
    .where(
      or(
        and(eq(notifications.read, true), lt(notifications.createdAt, readBefore)),
        and(or(eq(notifications.read, false), isNull(notifications.read)), lt(notifications.createdAt, unreadBefore)),
        lt(notifications.expiresAt, now)
      )
    )
    .returning({ id: notifications.id });
  return gone.length;
}

// ---------------------------------------------------------------------------------------------
// Who to notify
// ---------------------------------------------------------------------------------------------

/**
 * Active clinic users in the audience: chosen ids, everyone with one of the role names, or all
 * (bounded by `limit`). With no clinic, only the named users without one (medical reps).
 */
export async function activeStaffIds(
  tenantId: string | null,
  audience: { userIds?: readonly string[]; roles?: readonly string[]; allStaff?: boolean },
  limit: number,
  db: DbOrTx = getDb()
): Promise<string[]> {
  const ids = hexes(audience.userIds ?? []);
  if (!tenantId) {
    if (!ids.length) return [];
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, ids), eq(users.status, 'active'), isNull(users.tenantId)))
      .limit(limit);
    return rows.map((r) => r.id);
  }
  const tid = hex(tenantId);
  if (!tid) return [];
  const anyOf: SQL[] = [];
  if (audience.allStaff) anyOf.push(sql`true`);
  if (ids.length) anyOf.push(inArray(users.id, ids));
  if (audience.roles?.length) {
    anyOf.push(
      inArray(
        users.roleId,
        db
          .select({ id: roles.id })
          .from(roles)
          .where(and(inArray(roles.name, audience.roles as (typeof roles.$inferSelect)['name'][]), or(eq(roles.tenantId, tid), isNull(roles.tenantId))))
      )
    );
  }
  if (!anyOf.length) return [];
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.tenantId, tid), eq(users.status, 'active'), or(...anyOf)))
    .limit(limit);
  return rows.map((r) => r.id);
}

/** The clinic's active users other than `exceptUserId`, by name, with their role. */
export async function clinicColleagues(tenantId: string, exceptUserId: string, limit: number, db: DbOrTx = getDb()) {
  const tid = hex(tenantId);
  if (!tid) return [];
  return db
    .select({ id: users.id, name: users.name, email: users.email, role: roles.name, roleLabel: roles.displayName })
    .from(users)
    .leftJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(users.tenantId, tid), eq(users.status, 'active'), ne(users.id, hex(exceptUserId) ?? '')))
    .orderBy(asc(users.name))
    .limit(limit);
}

export async function isActiveUser(userId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const id = hex(userId);
  if (!id) return false;
  const [row] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, id), eq(users.status, 'active'))).limit(1);
  return !!row;
}

// ---------------------------------------------------------------------------------------------
// Delivery preferences
// ---------------------------------------------------------------------------------------------

export type StoredPreferences = { pausedUntil: Date | null; quietHours: QuietHours | null };

export async function getNotificationPreferences(userId: string, db: DbOrTx = getDb()): Promise<StoredPreferences | null> {
  const id = hex(userId);
  if (!id) return null;
  const [row] = await db
    .select({ pausedUntil: notificationPreferences.pausedUntil, quietHours: notificationPreferences.quietHours })
    .from(notificationPreferences)
    .where(eq(notificationPreferences.userId, id))
    .limit(1);
  return row ?? null;
}

/** Change the pause, the quiet hours or both (only what is given), creating the row if needed. */
export async function saveNotificationPreferences(
  userId: string,
  patch: { pausedUntil?: Date | null; quietHours?: QuietHours },
  db: DbOrTx = getDb()
): Promise<StoredPreferences> {
  const id = hex(userId);
  if (!id) throw new Error('Invalid user id');
  const set: Partial<typeof notificationPreferences.$inferInsert> = {};
  if (patch.pausedUntil !== undefined) set.pausedUntil = patch.pausedUntil;
  if (patch.quietHours) set.quietHours = patch.quietHours;
  const [row] = await db
    .insert(notificationPreferences)
    .values({ id: newId(), userId: id, ...set })
    .onConflictDoUpdate({ target: notificationPreferences.userId, set: { ...set, updatedAt: new Date() } })
    .returning({ pausedUntil: notificationPreferences.pausedUntil, quietHours: notificationPreferences.quietHours });
  return row;
}

/** The stored preferences of these users (those without a row are left out). */
export async function preferencesOfUsers(userIds: readonly string[], db: DbOrTx = getDb()) {
  const ids = hexes(userIds);
  if (!ids.length) return [];
  return db
    .select({ userId: notificationPreferences.userId, pausedUntil: notificationPreferences.pausedUntil, quietHours: notificationPreferences.quietHours })
    .from(notificationPreferences)
    .where(inArray(notificationPreferences.userId, ids));
}

// ---------------------------------------------------------------------------------------------
// Browser push subscriptions
// ---------------------------------------------------------------------------------------------

/**
 * Save a browser's subscription for this user (one row per endpoint: a browser that signs in
 * as someone else moves to them). A missing user agent keeps the stored one.
 */
export async function savePushSubscription(
  s: { endpoint: string; keys: { p256dh: string; auth: string }; userId: string; tenantId: string | null; userAgent?: string },
  db: DbOrTx = getDb()
): Promise<void> {
  const userId = hex(s.userId);
  if (!userId) throw new Error('Invalid user id');
  const tenantId = hex(s.tenantId);
  await db
    .insert(pushSubscriptions)
    .values({ id: newId(), endpoint: s.endpoint, keys: s.keys, userId, tenantId, userAgent: s.userAgent ?? null })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: {
        keys: s.keys,
        userId,
        tenantId,
        userAgent: sql`coalesce(excluded.user_agent, ${pushSubscriptions.userAgent})`,
        updatedAt: new Date(),
      },
    });
}

/** Remove one of the user's subscriptions, or all of them when no endpoint is given. */
export async function removePushSubscriptions(userId: string, endpoint?: string, db: DbOrTx = getDb()): Promise<void> {
  const id = hex(userId);
  if (!id) return;
  await db
    .delete(pushSubscriptions)
    .where(and(eq(pushSubscriptions.userId, id), endpoint ? eq(pushSubscriptions.endpoint, endpoint) : undefined));
}

/** A user's subscriptions, only those of one clinic when it is given; or a whole clinic's. */
export async function pushSubscriptionsFor(where: { userId?: string; tenantId?: string }, db: DbOrTx = getDb()) {
  const conds: SQL[] = [];
  if (where.userId) conds.push(eq(pushSubscriptions.userId, hex(where.userId) ?? ''));
  if (where.tenantId) conds.push(eq(pushSubscriptions.tenantId, hex(where.tenantId) ?? ''));
  if (!conds.length) return [];
  return db
    .select({ userId: pushSubscriptions.userId, endpoint: pushSubscriptions.endpoint, keys: pushSubscriptions.keys })
    .from(pushSubscriptions)
    .where(and(...conds));
}

export async function deletePushEndpoints(endpoints: readonly string[], db: DbOrTx = getDb()): Promise<void> {
  if (!endpoints.length) return;
  await db.delete(pushSubscriptions).where(inArray(pushSubscriptions.endpoint, [...endpoints]));
}

// ---------------------------------------------------------------------------------------------
// Messages to patients
// ---------------------------------------------------------------------------------------------

/** Of these patients, the active ones registered with the clinic (at most `limit`). */
export async function activeClinicPatientIds(tenantId: string, patientIds: readonly string[], limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const tid = hex(tenantId);
  const ids = hexes(patientIds).slice(0, limit);
  if (!tid || !ids.length) return [];
  const rows = await db
    .select({ id: patients.id })
    .from(patients)
    .innerJoin(patientTenants, and(eq(patientTenants.patientId, patients.id), eq(patientTenants.tenantId, tid)))
    .where(and(inArray(patients.id, ids), eq(patients.active, true)));
  return rows.map((r) => r.id);
}

/** Write one message per patient; returns their ids, in the patients' order. */
export async function insertPatientMessages(
  tenantId: string,
  patientIds: readonly string[],
  m: { kind: 'message' | 'announcement'; title: string; message: string; sender: PatientMessageSender; batchId: string },
  db: DbOrTx = getDb()
): Promise<{ id: string; patientId: string }[]> {
  if (!patientIds.length) return [];
  const sender = { ...m.sender, userId: hex(m.sender.userId) ?? undefined };
  return db
    .insert(patientMessages)
    .values(patientIds.map((patientId) => ({ id: newId(), tenantId, patientId, kind: m.kind, title: m.title, message: m.message, sender, batchId: m.batchId })))
    .returning({ id: patientMessages.id, patientId: patientMessages.patientId });
}

/** The latest messages the clinic sent one patient. */
export async function listPatientMessages(tenantId: string, patientId: string, limit: number, db: DbOrTx = getDb()) {
  const tid = hex(tenantId);
  const pid = hex(patientId);
  if (!tid || !pid) return [];
  return db
    .select({
      id: patientMessages.id,
      kind: patientMessages.kind,
      title: patientMessages.title,
      message: patientMessages.message,
      sender: patientMessages.sender,
      createdAt: patientMessages.createdAt,
    })
    .from(patientMessages)
    .where(and(eq(patientMessages.tenantId, tid), eq(patientMessages.patientId, pid)))
    .orderBy(desc(patientMessages.createdAt), desc(patientMessages.id))
    .limit(limit);
}

/** A patient's first name (for a family member's copy of a push). */
export async function patientFirstName(patientId: string, db: DbOrTx = getDb()): Promise<string | null> {
  const id = hex(patientId);
  if (!id) return null;
  const [row] = await db.select({ firstName: patients.firstName }).from(patients).where(eq(patients.id, id)).limit(1);
  return row?.firstName ?? null;
}

/** The clinic patient's active flag, or null when they aren't the clinic's. */
export async function clinicPatientActive(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<boolean | null> {
  const tid = hex(tenantId);
  const pid = hex(patientId);
  if (!tid || !pid) return null;
  const [row] = await db
    .select({ active: patients.active })
    .from(patients)
    .innerJoin(patientTenants, and(eq(patientTenants.patientId, patients.id), eq(patientTenants.tenantId, tid)))
    .where(eq(patients.id, pid))
    .limit(1);
  return row ? row.active : null;
}
