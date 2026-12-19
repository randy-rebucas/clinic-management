import 'server-only';

import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { mobileDevices } from '@/lib/db/schema';
import { PUSH_CATEGORIES, type PushCategory } from '@/lib/push-categories';

/**
 * Mobile app installs for push delivery (Expo tokens) and per-device sign-out. A device belongs
 * to one patient record (`patient_id`) or one staff login (`user_id`, today medical reps).
 * Replaces models/MobileDevice.
 */

export type MobileDeviceRow = typeof mobileDevices.$inferSelect;
export type PushPrefs = Partial<Record<PushCategory, boolean>>;

const hex = (id: unknown): string | null => (isHexId(String(id ?? '').toLowerCase()) ? String(id).toLowerCase() : null);

/** The registration as the Mongo lean document read (the app ignores it, but keep the shape). */
export function deviceDoc(row: MobileDeviceRow): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    _id: row.id,
    ...(row.patientId ? { patientId: row.patientId } : {}),
    ...(row.userId ? { userId: row.userId } : {}),
    tenantId: row.tenantId,
    deviceId: row.deviceId,
    ...(row.pushToken ? { pushToken: row.pushToken } : {}),
    platform: row.platform,
    ...(row.appVersion ? { appVersion: row.appVersion } : {}),
    ...(row.pushPrefs ? { pushPrefs: row.pushPrefs } : {}),
    lastSeenAt: row.lastSeenAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (doc.tenantId === null && row.userId) delete doc.tenantId;
  return doc;
}

export type DeviceRegistration = {
  deviceId: string;
  platform: 'ios' | 'android';
  pushToken?: string | null;
  appVersion?: string | null;
};

const revoke = { revokedAt: sql`now()`, pushToken: null, updatedAt: sql`now()` } as const;

/**
 * Register (or refresh) a patient's device. Any other patient's live registration of the same
 * device or push token is revoked, and so is this patient's registration of the token under an
 * older device id (a reinstall). `tenantId` is the clinic a scoped session is limited to.
 */
export async function registerPatientDevice(
  patientId: string,
  input: DeviceRegistration & { tenantId: string | null },
  db: DbOrTx = getDb()
): Promise<MobileDeviceRow> {
  const pid = hex(patientId)!;
  const token = input.pushToken || null;
  return db.transaction(async (tx) => {
    await tx
      .update(mobileDevices)
      .set(revoke)
      .where(
        and(
          or(ne(mobileDevices.patientId, pid), isNull(mobileDevices.patientId)),
          isNull(mobileDevices.revokedAt),
          token ? or(eq(mobileDevices.deviceId, input.deviceId), eq(mobileDevices.pushToken, token)) : eq(mobileDevices.deviceId, input.deviceId)
        )
      );
    if (token) {
      await tx
        .update(mobileDevices)
        .set(revoke)
        .where(and(eq(mobileDevices.patientId, pid), ne(mobileDevices.deviceId, input.deviceId), eq(mobileDevices.pushToken, token), isNull(mobileDevices.revokedAt)));
    }
    // A token or version left out keeps the stored one (Mongoose dropped undefined keys from $set).
    const values = {
      platform: input.platform,
      ...(input.pushToken !== undefined ? { pushToken: token } : {}),
      ...(input.appVersion !== undefined ? { appVersion: input.appVersion || null } : {}),
      lastSeenAt: sql`now()`,
      revokedAt: null,
      tenantId: hex(input.tenantId),
      updatedAt: sql`now()`,
    };
    const [row] = await tx
      .insert(mobileDevices)
      .values({ id: newId(), patientId: pid, deviceId: input.deviceId, ...values, pushToken: token, appVersion: input.appVersion || null, lastSeenAt: new Date(), updatedAt: new Date() })
      .onConflictDoUpdate({ target: [mobileDevices.patientId, mobileDevices.deviceId], set: values })
      .returning();
    return row;
  });
}

/**
 * Register (or refresh) a staff login's device. Other logins' registrations of the same device,
 * and of the same push token under any login or device id, are deleted. The clinic is recorded
 * when the registration is made.
 */
export async function registerUserDevice(
  userId: string,
  input: DeviceRegistration & { tenantId: string | null },
  db: DbOrTx = getDb()
): Promise<MobileDeviceRow> {
  const uid = hex(userId)!;
  const token = input.pushToken ?? null;
  return db.transaction(async (tx) => {
    await tx
      .delete(mobileDevices)
      .where(and(eq(mobileDevices.deviceId, input.deviceId), isNull(mobileDevices.patientId), or(ne(mobileDevices.userId, uid), isNull(mobileDevices.userId))));
    if (token) {
      await tx
        .delete(mobileDevices)
        .where(
          and(
            eq(mobileDevices.pushToken, token),
            isNull(mobileDevices.patientId),
            or(ne(mobileDevices.userId, uid), isNull(mobileDevices.userId), ne(mobileDevices.deviceId, input.deviceId))
          )
        );
    }
    const values = {
      platform: input.platform,
      ...(input.pushToken !== undefined ? { pushToken: token } : {}),
      ...(input.appVersion !== undefined ? { appVersion: input.appVersion ?? null } : {}),
      lastSeenAt: sql`now()`,
      revokedAt: null,
      updatedAt: sql`now()`,
    };
    const [row] = await tx
      .insert(mobileDevices)
      .values({ id: newId(), userId: uid, deviceId: input.deviceId, tenantId: hex(input.tenantId), ...values, pushToken: token, appVersion: input.appVersion ?? null, lastSeenAt: new Date(), updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [mobileDevices.userId, mobileDevices.deviceId],
        targetWhere: sql`${mobileDevices.userId} is not null`,
        set: values,
      })
      .returning();
    return row;
  });
}

/** Sign a patient's device out of push. False when the patient has no such device. */
export async function revokePatientDevice(patientId: string, deviceId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const pid = hex(patientId);
  if (!pid) return false;
  const rows = await db
    .update(mobileDevices)
    .set(revoke)
    .where(and(eq(mobileDevices.patientId, pid), eq(mobileDevices.deviceId, deviceId)))
    .returning({ id: mobileDevices.id });
  return rows.length > 0;
}

/** Sign a staff login's device out of push. False when the login has no such device. */
export async function revokeUserDevice(userId: string, deviceId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const uid = hex(userId);
  if (!uid) return false;
  const rows = await db
    .update(mobileDevices)
    .set(revoke)
    .where(and(eq(mobileDevices.userId, uid), eq(mobileDevices.deviceId, deviceId)))
    .returning({ id: mobileDevices.id });
  return rows.length > 0;
}

/** Revoke every live device of a patient record, except `keepDeviceId`. */
export async function revokePatientDevices(patientId: string, keepDeviceId?: string, db: DbOrTx = getDb()): Promise<void> {
  const pid = hex(patientId);
  if (!pid) return;
  await db
    .update(mobileDevices)
    .set(revoke)
    .where(and(eq(mobileDevices.patientId, pid), isNull(mobileDevices.revokedAt), keepDeviceId ? ne(mobileDevices.deviceId, keepDeviceId) : undefined));
}

/** A live device's push preferences, every category filled in (unset = on); null when unknown. */
export async function patientDevicePrefs(patientId: string, deviceId: string, db: DbOrTx = getDb()): Promise<Record<PushCategory, boolean> | null> {
  const pid = hex(patientId);
  if (!pid) return null;
  const [row] = await db
    .select({ prefs: mobileDevices.pushPrefs })
    .from(mobileDevices)
    .where(and(eq(mobileDevices.patientId, pid), eq(mobileDevices.deviceId, deviceId), isNull(mobileDevices.revokedAt)))
    .limit(1);
  return row ? normalizePushPrefs(row.prefs) : null;
}

/** Merge category switches into a live device's preferences; null when the device is unknown. */
export async function setPatientDevicePrefs(
  patientId: string,
  deviceId: string,
  changes: PushPrefs,
  db: DbOrTx = getDb()
): Promise<Record<PushCategory, boolean> | null> {
  const pid = hex(patientId);
  if (!pid) return null;
  const [row] = await db
    .update(mobileDevices)
    .set({ pushPrefs: sql`coalesce(${mobileDevices.pushPrefs}, '{}'::jsonb) || ${JSON.stringify(changes)}::jsonb`, updatedAt: sql`now()` })
    .where(and(eq(mobileDevices.patientId, pid), eq(mobileDevices.deviceId, deviceId), isNull(mobileDevices.revokedAt)))
    .returning({ prefs: mobileDevices.pushPrefs });
  return row ? normalizePushPrefs(row.prefs) : null;
}

export function normalizePushPrefs(prefs: PushPrefs | null | undefined): Record<PushCategory, boolean> {
  return Object.fromEntries(PUSH_CATEGORIES.map((c) => [c, prefs?.[c] !== false])) as Record<PushCategory, boolean>;
}

const notMuted = (category: PushCategory | null) =>
  category ? sql`coalesce((${mobileDevices.pushPrefs} ->> ${category})::boolean, true)` : undefined;

/**
 * Push tokens of these patient records' live devices: unscoped ones, plus those scoped to
 * `tenantId` when given, each with the record it signed in as. Devices that muted `category` are
 * left out.
 */
export async function patientPushTokens(
  patientIds: unknown[],
  tenantId: string | null,
  category: PushCategory | null,
  db: DbOrTx = getDb()
): Promise<{ token: string; patientId: string }[]> {
  const ids = [...new Set(patientIds.map(hex).filter((id): id is string => !!id))];
  if (!ids.length) return [];
  const tid = hex(tenantId);
  const rows = await db
    .select({ token: mobileDevices.pushToken, patientId: mobileDevices.patientId })
    .from(mobileDevices)
    .where(
      and(
        inArray(mobileDevices.patientId, ids),
        tid ? or(isNull(mobileDevices.tenantId), eq(mobileDevices.tenantId, tid)) : isNull(mobileDevices.tenantId),
        isNull(mobileDevices.revokedAt),
        sql`${mobileDevices.pushToken} is not null`,
        notMuted(category)
      )
    );
  return rows.map((r) => ({ token: r.token!, patientId: r.patientId! }));
}

/** Push tokens of a staff login's live devices seen since `seenSince`, unless muted. */
export async function userPushTokens(userId: string, seenSince: Date, category: PushCategory | null, db: DbOrTx = getDb()): Promise<string[]> {
  const uid = hex(userId);
  if (!uid) return [];
  const rows = await db
    .select({ token: mobileDevices.pushToken })
    .from(mobileDevices)
    .where(
      and(
        eq(mobileDevices.userId, uid),
        sql`${mobileDevices.lastSeenAt} >= ${seenSince.toISOString()}::timestamptz`,
        isNull(mobileDevices.revokedAt),
        sql`${mobileDevices.pushToken} is not null`,
        notMuted(category)
      )
    );
  return rows.map((r) => r.token!);
}

/** Forget push tokens Expo reported as no longer registered. */
export async function clearPushTokens(tokens: string[], db: DbOrTx = getDb()): Promise<void> {
  if (!tokens.length) return;
  await db.update(mobileDevices).set({ pushToken: null, updatedAt: sql`now()` }).where(inArray(mobileDevices.pushToken, tokens));
}
