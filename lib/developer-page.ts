import 'server-only';
import type { ApiScope } from '@/lib/domain/ApiKey';
import type { WebhookEvent } from '@/lib/domain/WebhookEndpoint';
import { listApiKeys, listWebhookDeliveries, listWebhookEndpoints } from '@/lib/data/developer';
import { tenantHasApiAccess } from '@/lib/api-keys';

export interface DeveloperPageData {
  plan: { apiAccess: boolean; webhooks: boolean };
  apiBase: string;
  keys: Array<{ id: string; name: string; preview: string; scopes: ApiScope[]; createdAt: string; createdByEmail: string | null; lastUsedAt: string | null; revokedAt: string | null }>;
  endpoints: Array<{ id: string; url: string; description: string | null; events: WebhookEvent[]; enabled: boolean; disabledReason: string | null; consecutiveFailures: number; createdAt: string }>;
  deliveries: Array<{ id: string; endpointId: string; event: string; status: 'pending' | 'succeeded' | 'failed'; attempts: number; responseStatus: number | null; error: string | null; createdAt: string; lastAttemptAt: string | null; nextAttemptAt: string | null }>;
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

export async function loadDeveloperPage(tenantId: string, origin: string): Promise<DeveloperPageData> {
  const [apiAccess, webhooks, keys, endpoints, deliveries] = await Promise.all([
    tenantHasApiAccess(tenantId, 'apiAccess'),
    tenantHasApiAccess(tenantId, 'webhooks'),
    listApiKeys(tenantId),
    listWebhookEndpoints(tenantId),
    listWebhookDeliveries(tenantId, 50),
  ]);
  return {
    plan: { apiAccess, webhooks },
    apiBase: `${origin}/api/v1`,
    keys: keys.map((k) => ({
      id: k.id,
      name: k.name,
      preview: k.preview,
      scopes: k.scopes,
      createdAt: iso(k.createdAt)!,
      createdByEmail: k.createdByEmail ?? null,
      lastUsedAt: iso(k.lastUsedAt),
      revokedAt: iso(k.revokedAt),
    })),
    endpoints: endpoints.map((e) => ({
      id: e.id,
      url: e.url,
      description: e.description ?? null,
      events: e.events as WebhookEvent[],
      enabled: e.enabled !== false,
      disabledReason: e.disabledReason ?? null,
      consecutiveFailures: e.consecutiveFailures ?? 0,
      createdAt: iso(e.createdAt)!,
    })),
    deliveries: deliveries.map((d) => ({
      id: d.id,
      endpointId: d.endpointId,
      event: d.event,
      status: d.status ?? 'pending',
      attempts: d.attempts ?? 0,
      responseStatus: d.responseStatus ?? null,
      error: d.error ?? null,
      createdAt: iso(d.createdAt)!,
      lastAttemptAt: iso(d.lastAttemptAt),
      nextAttemptAt: d.status === 'pending' ? iso(d.nextAttemptAt) : null,
    })),
  };
}
