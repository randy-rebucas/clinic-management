import 'server-only';

import { and, eq } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { tenants } from '@/lib/db/schema';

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
