import 'server-only';

import { eq, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { platformNonces, platformSettings, PLATFORM_SETTING_KEYS } from '@/lib/db/schema';

/**
 * Platform → Configuration sections (`platform_settings`) and the platform console's single-use
 * token ids (`platform_nonces`). Replace models/PlatformSetting and models/PlatformNonce.
 */

export type PlatformSettingKey = (typeof PLATFORM_SETTING_KEYS)[number];
export type PlatformSettingRow = {
  data: Record<string, unknown>;
  secrets?: Record<string, string>;
  updatedAt?: Date;
  updatedBy?: string;
};

/** A section with its encrypted secrets (callers decrypt), or null when never saved. */
export async function readPlatformSetting(key: PlatformSettingKey, db: DbOrTx = getDb()): Promise<PlatformSettingRow | null> {
  const [row] = await db
    .select({ data: platformSettings.data, secrets: platformSettings.secrets, updatedAt: platformSettings.updatedAt, updatedBy: platformSettings.updatedBy })
    .from(platformSettings)
    .where(eq(platformSettings.key, key))
    .limit(1);
  if (!row) return null;
  return {
    data: row.data ?? {},
    ...(row.secrets ? { secrets: row.secrets } : {}),
    updatedAt: row.updatedAt,
    ...(row.updatedBy != null ? { updatedBy: row.updatedBy } : {}),
  };
}

/**
 * Save a section: its plain values replace the old ones; secrets (already encrypted) are merged
 * in, and the names in `unset` removed.
 */
export async function savePlatformSetting(
  key: PlatformSettingKey,
  data: Record<string, unknown>,
  by: string,
  secrets?: { set?: Record<string, string>; unset?: string[] },
  db: DbOrTx = getDb()
): Promise<void> {
  const set = JSON.stringify(secrets?.set ?? {});
  // A JS array in a sql`` fragment becomes a tuple, so pass the names as a JSON array.
  const unset = sql`array(select jsonb_array_elements_text(${JSON.stringify(secrets?.unset ?? [])}::jsonb))`;
  const merged = sql`(coalesce(${platformSettings.secrets}, '{}'::jsonb) || ${set}::jsonb) - ${unset}`;
  await db
    .insert(platformSettings)
    .values({ id: newId(), key, data, updatedBy: by, secrets: sql`(${set}::jsonb - ${unset})` })
    .onConflictDoUpdate({
      target: platformSettings.key,
      set: { data, updatedBy: by, secrets: merged, updatedAt: new Date() },
    });
}

/**
 * Spend a token id once. False when it was spent already (the unique jti makes the second
 * insert a no-op).
 */
export async function spendPlatformNonce(jti: string, purpose: 'platform-login' | 'view-as', expiresAt: Date, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .insert(platformNonces)
    .values({ id: newId(), jti, purpose, expiresAt })
    .onConflictDoNothing({ target: platformNonces.jti })
    .returning({ id: platformNonces.id });
  return rows.length > 0;
}
