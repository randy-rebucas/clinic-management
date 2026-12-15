import { NextRequest, NextResponse } from 'next/server';
import { requireApiKey, isApiError } from '@/lib/api-keys';
import { apiKeyName } from '@/lib/data/developer';
import { clinicsPublicInfo, getTenantZoneAndCode } from '@/lib/data/tenants';

/** GET /api/v1/me — the clinic and scopes this key belongs to. Any valid key may call it. */
export async function GET(request: NextRequest) {
  const ctx = await requireApiKey(request, null);
  if (isApiError(ctx)) return ctx;

  const [[tenant], zone, name] = await Promise.all([
    clinicsPublicInfo([ctx.tenantId]),
    getTenantZoneAndCode(ctx.tenantId),
    apiKeyName(ctx.apiKeyId),
  ]);
  return NextResponse.json({
    clinic: {
      id: ctx.tenantId,
      name: tenant?.displayName || tenant?.name,
      subdomain: tenant?.subdomain,
      timezone: zone?.timezone ?? 'UTC',
    },
    key: { id: ctx.keyId, name: name ?? undefined, scopes: ctx.scopes },
  });
}
