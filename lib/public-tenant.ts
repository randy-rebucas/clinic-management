import { activeClinicName } from '@/lib/data/tenants';
import { getTenantContext } from '@/lib/tenant';
import { isValidId } from '@/lib/api/tenant-session';
import { type IdLike } from '@/lib/db/ids';

/**
 * Resolve the clinic for a public request. The subdomain wins; on the root domain the
 * booking page lets the visitor pick a clinic, so an explicit id is accepted only if it
 * names an active tenant.
 */
export async function resolvePublicTenant(explicitTenantId: unknown): Promise<IdLike | null> {
  const ctx = await getTenantContext();
  if (ctx.tenantId) return String(ctx.tenantId).toLowerCase();
  if (!isValidId(explicitTenantId)) return null;
  const id = String(explicitTenantId).toLowerCase();
  return (await activeClinicName(id)) !== null ? String(id).toLowerCase() : null;
}
