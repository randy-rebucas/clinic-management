/**
 * Tenant context utilities for multi-tenant support
 */
import 'server-only';

import { cache } from 'react';
import { headers } from 'next/headers';
import { extractSubdomain } from '@/lib/subdomain';
import { findActiveTenantBySubdomain as findActiveTenant, findTenantSubdomain, type TenantData } from '@/lib/data/tenants';

export type { TenantData };

export interface TenantContext {
  tenantId: string | null;
  subdomain: string | null;
  tenant: TenantData | null;
}

export { extractSubdomain };

/**
 * Active tenants by subdomain, per instance. Every request on a clinic subdomain resolves its
 * tenant, so this saves a read per request. Only hits are kept: a clinic onboarded a moment
 * ago is found at once. Other instances see a change (suspension, settings) within the TTL.
 */
const TENANT_CACHE_TTL_MS = 60 * 1000;
const tenantBySubdomain = new Map<string, { tenant: TenantData; expires: number }>();

async function findActiveTenantBySubdomain(subdomain: string): Promise<TenantData | null> {
  const hit = tenantBySubdomain.get(subdomain);
  if (hit && hit.expires > Date.now()) return hit.tenant;

  const tenant = await findActiveTenant(subdomain);

  if (tenant) tenantBySubdomain.set(subdomain, { tenant, expires: Date.now() + TENANT_CACHE_TTL_MS });
  else tenantBySubdomain.delete(subdomain);
  return tenant;
}

/** Forget cached tenants on this instance; call after changing a tenant. */
export function clearTenantCache(): void {
  tenantBySubdomain.clear();
}

/**
 * Get tenant context from request headers
 * This is used in server components and API routes (memoized per request)
 */
export const getTenantContext = cache(async (): Promise<TenantContext> => {
  // Outside the try: headers() throws to mark the route dynamic during
  // prerendering, and swallowing that would bake a tenant-less static page.
  const headersList = await headers();
  const host = headersList.get('host') || headersList.get('x-forwarded-host');
  const subdomain = extractSubdomain(host);

  try {
    if (!subdomain) {
      return {
        tenantId: null,
        subdomain: null,
        tenant: null,
      };
    }

    const tenant = await findActiveTenantBySubdomain(subdomain.toLowerCase());

    if (!tenant) {
      return {
        tenantId: null,
        subdomain,
        tenant: null,
      };
    }

    return { tenantId: tenant._id, subdomain: tenant.subdomain, tenant };
  } catch (error) {
    console.error('Error getting tenant context:', error);
    return {
      tenantId: null,
      subdomain: null,
      tenant: null,
    };
  }
});

/**
 * Get tenant ID from request headers (lightweight version)
 */
export async function getTenantId(): Promise<string | null> {
  const context = await getTenantContext();
  return context.tenantId;
}

/** Subdomains by clinic id. A subdomain never changes once the clinic exists, so this never goes stale. */
const subdomainById = new Map<string, string>();

/**
 * The clinic's subdomain, which names its folder in file storage (lib/cloudinary.ts). Throws
 * when the clinic doesn't exist: a file must never be stored without its owner's folder.
 */
export async function getTenantSubdomain(tenantId: string): Promise<string> {
  const known = subdomainById.get(tenantId);
  if (known) return known;
  const subdomain = await findTenantSubdomain(tenantId);
  if (!subdomain) throw new Error(`Clinic ${tenantId} has no subdomain`);
  subdomainById.set(tenantId, subdomain);
  return subdomain;
}

/**
 * Verify that a tenant exists and is active
 */
export async function verifyTenant(subdomain: string): Promise<TenantData | null> {
  try {
    return await findActiveTenant(subdomain.toLowerCase());
  } catch (error) {
    console.error('Error verifying tenant:', error);
    return null;
  }
}

/**
 * Get root domain from environment or default
 */
export function getRootDomain(): string {
  return process.env.ROOT_DOMAIN || 'localhost';
}

