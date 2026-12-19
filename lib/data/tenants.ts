import 'server-only';

import { and, eq, inArray, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { tenants } from '@/lib/db/schema';
import { isHexId } from '@/lib/db/ids';

/**
 * Tenant reads (Postgres). Replaces the Tenant model queries in lib/tenant.ts.
 * Shapes match what the Mongo version returned, so callers don't change.
 */

export type TenantData = {
  _id: string;
  name: string;
  subdomain: string;
  displayName?: string;
  status: 'active' | 'inactive' | 'suspended';
  settings?: {
    timezone?: string;
    currency?: string;
    dateFormat?: string;
    logo?: string;
    primaryColor?: string;
    secondaryColor?: string;
  };
  subscription?: {
    plan?: string;
    status?: 'active' | 'cancelled' | 'expired';
    expiresAt?: Date | string;
  };
};

const contextColumns = {
  id: tenants.id,
  name: tenants.name,
  subdomain: tenants.subdomain,
  displayName: tenants.displayName,
  status: tenants.status,
  settings: tenants.settings,
  subscriptionPlan: tenants.subscriptionPlan,
  subscriptionStatus: tenants.subscriptionStatus,
  subscriptionExpiresAt: tenants.subscriptionExpiresAt,
};

type ContextRow = {
  id: string;
  name: string;
  subdomain: string;
  displayName: string | null;
  status: TenantData['status'];
  settings: TenantData['settings'] | null;
  subscriptionPlan: string | null;
  subscriptionStatus: 'active' | 'cancelled' | 'expired' | null;
  subscriptionExpiresAt: Date | null;
};

function toTenantData(row: ContextRow): TenantData {
  // Mongo had `subscription` whenever the clinic was ever subscribed; the copy keeps
  // subscription_status set in exactly those cases (it defaults to 'active' there).
  const hasSubscription = row.subscriptionStatus != null || row.subscriptionPlan != null || row.subscriptionExpiresAt != null;
  return {
    _id: row.id,
    name: row.name,
    subdomain: row.subdomain,
    displayName: row.displayName ?? undefined,
    status: row.status,
    settings: row.settings ?? undefined,
    subscription: hasSubscription
      ? {
          plan: row.subscriptionPlan ?? undefined,
          status: row.subscriptionStatus ?? undefined,
          expiresAt: row.subscriptionExpiresAt ?? undefined,
        }
      : undefined,
  };
}

/** The active clinic on a subdomain (already lowercased by the caller), or null. */
export async function findActiveTenantBySubdomain(subdomain: string, db: DbOrTx = getDb()): Promise<TenantData | null> {
  const [row] = await db
    .select(contextColumns)
    .from(tenants)
    .where(and(eq(tenants.subdomain, subdomain), eq(tenants.status, 'active')))
    .limit(1);
  return row ? toTenantData(row as ContextRow) : null;
}

/** A clinic's subdomain by id, or null when the clinic doesn't exist. */
export async function findTenantSubdomain(tenantId: string, db: DbOrTx = getDb()): Promise<string | null> {
  const [row] = await db.select({ subdomain: tenants.subdomain }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  return row?.subdomain ?? null;
}

/** The clinic record's time zone, location code and subdomain (the settings page and route). */
export async function getTenantZoneAndCode(
  tenantId: string,
  db: DbOrTx = getDb()
): Promise<{ timezone: string | null; locationCode: string | null; subdomain: string } | null> {
  if (!isHexId(tenantId)) return null;
  const [row] = await db
    .select({ settings: tenants.settings, locationCode: tenants.locationCode, subdomain: tenants.subdomain })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  return row ? { timezone: row.settings?.timezone ?? null, locationCode: row.locationCode, subdomain: row.subdomain } : null;
}

/** Set the clinic's time zone (tenants.settings.timezone), keeping the other settings. */
export async function setTenantTimezone(tenantId: string, timezone: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(tenants)
    .set({ settings: sql`jsonb_set(coalesce(${tenants.settings}, '{}'::jsonb), '{timezone}', to_jsonb(${timezone}::text))` })
    .where(eq(tenants.id, tenantId));
}

/** Set (or clear with null) the clinic's location code. A code another clinic has fails with 23505. */
export async function setTenantLocationCode(tenantId: string, code: string | null, db: DbOrTx = getDb()): Promise<void> {
  await db.update(tenants).set({ locationCode: code }).where(eq(tenants.id, tenantId));
}

/** Whether any clinic, active or not, has this subdomain. */
export async function subdomainTaken(subdomain: string, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.subdomain, subdomain)).limit(1);
  return !!row;
}

/** Clinic names as the patient app shows them (display name, else name), by tenant id. */
export async function clinicDisplayNames(ids: unknown[], db: DbOrTx = getDb()): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.map(String))].filter(isHexId);
  if (!wanted.length) return new Map();
  const rows = await db
    .select({ id: tenants.id, name: tenants.name, displayName: tenants.displayName })
    .from(tenants)
    .where(inArray(tenants.id, wanted));
  return new Map(rows.map((t) => [t.id, t.displayName || t.name || 'Clinic']));
}

/** The clinic's display name (else name) when it is active; null otherwise. */
export async function activeClinicName(id: string, db: DbOrTx = getDb()): Promise<string | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({ name: tenants.name, displayName: tenants.displayName })
    .from(tenants)
    .where(and(eq(tenants.id, id.toLowerCase()), eq(tenants.status, 'active')));
  return row ? row.displayName || row.name || 'Clinic' : null;
}

/** Public clinic info (name, display name, subdomain) for these ids, as the Mongo lean read gave it. */
export async function clinicsPublicInfo(ids: unknown[], db: DbOrTx = getDb()) {
  const wanted = [...new Set(ids.map(String))].filter(isHexId);
  if (!wanted.length) return [];
  const rows = await db
    .select({ id: tenants.id, name: tenants.name, displayName: tenants.displayName, subdomain: tenants.subdomain })
    .from(tenants)
    .where(inArray(tenants.id, wanted));
  return rows.map((t) => ({
    _id: t.id,
    name: t.name,
    ...(t.displayName != null ? { displayName: t.displayName } : {}),
    subdomain: t.subdomain,
  }));
}

/** Location codes of the clinics among `ids` that have one. */
export async function tenantLocationCodes(ids: unknown[], db: DbOrTx = getDb()): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.map(String))].filter(isHexId);
  if (!wanted.length) return new Map();
  const rows = await db
    .select({ id: tenants.id, locationCode: tenants.locationCode })
    .from(tenants)
    .where(and(inArray(tenants.id, wanted), sql`${tenants.locationCode} is not null`));
  return new Map(rows.map((t) => [t.id, t.locationCode!]));
}

export type TenantZoneRow = { id: string; name: string; displayName: string | null; timezone: string | null };

const zoneColumns = {
  id: tenants.id,
  name: tenants.name,
  displayName: tenants.displayName,
  timezone: sql<string | null>`${tenants.settings}->>'timezone'`,
};

/** Every active clinic with its name and time zone (the automation runs). */
export async function listActiveTenantZones(db: DbOrTx = getDb()): Promise<TenantZoneRow[]> {
  return db.select(zoneColumns).from(tenants).where(eq(tenants.status, 'active')).orderBy(tenants.id);
}

/** One clinic's name and time zone, whatever its status. */
export async function getTenantZone(tenantId: string, db: DbOrTx = getDb()): Promise<TenantZoneRow | null> {
  const id = tenantId.toLowerCase();
  if (!isHexId(id)) return null;
  const [row] = await db.select(zoneColumns).from(tenants).where(eq(tenants.id, id)).limit(1);
  return row ?? null;
}
