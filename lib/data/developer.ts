import 'server-only';

import { and, asc, desc, eq, inArray, lte, sql, getTableColumns } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { apiKeys, idempotencyKeys, tenants, webhookDeliveries, webhookEndpoints } from '@/lib/db/schema';
import type { ApiScope } from '@/lib/domain/ApiKey';

/**
 * The developer area: public API keys (`api_keys`), outgoing webhooks (`webhook_endpoints`,
 * `webhook_deliveries`) and the mobile apps' idempotency keys (`idempotency_keys`).
 * Replaces models/ApiKey, WebhookEndpoint, WebhookDelivery and IdempotencyKey.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);

// ---------------------------------------------------------------------------------------------
// Plan check
// ---------------------------------------------------------------------------------------------

/** The columns tenantHasApiAccess needs, or null when the clinic is not found. */
export async function tenantApiPlan(tenantId: string, db: DbOrTx = getDb()) {
  const id = hex(tenantId);
  if (!id) return null;
  const [row] = await db
    .select({
      status: tenants.status,
      plan: tenants.subscriptionPlan,
      subscriptionStatus: tenants.subscriptionStatus,
      expiresAt: tenants.subscriptionExpiresAt,
    })
    .from(tenants)
    .where(eq(tenants.id, id))
    .limit(1);
  return row ?? null;
}

// ---------------------------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------------------------

export type ApiKeyAuth = {
  id: string;
  tenantId: string;
  scopes: ApiScope[];
  secretHash: string;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
};

/** The key behind a public keyId, with its secret hash (for the constant-time compare). */
export async function findApiKeyByKeyId(keyId: string, db: DbOrTx = getDb()): Promise<ApiKeyAuth | null> {
  const [row] = await db
    .select({
      id: apiKeys.id,
      tenantId: apiKeys.tenantId,
      scopes: apiKeys.scopes,
      secretHash: apiKeys.secretHash,
      revokedAt: apiKeys.revokedAt,
      lastUsedAt: apiKeys.lastUsedAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.keyId, keyId))
    .limit(1);
  return row ?? null;
}

export async function touchApiKey(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, id));
}

export async function apiKeyName(id: string, db: DbOrTx = getDb()): Promise<string | null> {
  const [row] = await db.select({ name: apiKeys.name }).from(apiKeys).where(eq(apiKeys.id, id)).limit(1);
  return row?.name ?? null;
}

export async function countActiveApiKeys(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(apiKeys)
    .where(and(eq(apiKeys.tenantId, tenantId), sql`${apiKeys.revokedAt} is null`));
  return row?.n ?? 0;
}

export async function createApiKey(
  input: { tenantId: string; name: string; keyId: string; secretHash: string; preview: string; scopes: ApiScope[]; createdById?: string; createdByEmail?: string },
  db: DbOrTx = getDb()
): Promise<{ id: string; name: string; scopes: ApiScope[] }> {
  const [row] = await db
    .insert(apiKeys)
    .values({
      id: newId(),
      tenantId: input.tenantId,
      name: input.name,
      keyId: input.keyId,
      secretHash: input.secretHash,
      preview: input.preview,
      scopes: input.scopes,
      createdById: hex(input.createdById),
      createdByEmail: input.createdByEmail ?? null,
    })
    .returning({ id: apiKeys.id, name: apiKeys.name, scopes: apiKeys.scopes });
  return row;
}

/** Revoke a clinic's key; null when it is not the clinic's or already revoked. */
export async function revokeApiKey(id: string, tenantId: string, db: DbOrTx = getDb()): Promise<{ name: string; preview: string } | null> {
  const [row] = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, id), eq(apiKeys.tenantId, tenantId), sql`${apiKeys.revokedAt} is null`))
    .returning({ name: apiKeys.name, preview: apiKeys.preview });
  return row ?? null;
}

/** Active keys first, then revoked; newest first within each. */
export async function listApiKeys(tenantId: string, db: DbOrTx = getDb()) {
  return db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      preview: apiKeys.preview,
      scopes: apiKeys.scopes,
      createdAt: apiKeys.createdAt,
      createdByEmail: apiKeys.createdByEmail,
      lastUsedAt: apiKeys.lastUsedAt,
      revokedAt: apiKeys.revokedAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.tenantId, tenantId))
    // Mongo sorted revokedAt ascending, which puts the nulls (active keys) first.
    .orderBy(sql`${apiKeys.revokedAt} asc nulls first`, desc(apiKeys.createdAt))
    .limit(100);
}

// ---------------------------------------------------------------------------------------------
// Webhook endpoints
// ---------------------------------------------------------------------------------------------

/** True when the clinic has an enabled endpoint subscribed to the event. */
export async function hasWebhookEndpoint(tenantId: string, event: string, db: DbOrTx = getDb()): Promise<boolean> {
  const id = hex(tenantId);
  if (!id) return false;
  const [row] = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.tenantId, id), eq(webhookEndpoints.enabled, true), sql`${webhookEndpoints.events} @> array[${event}]::text[]`))
    .limit(1);
  return !!row;
}

export async function subscribedEndpointIds(tenantId: string, event: string, db: DbOrTx = getDb()): Promise<string[]> {
  const id = hex(tenantId);
  if (!id) return [];
  const rows = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.tenantId, id), eq(webhookEndpoints.enabled, true), sql`${webhookEndpoints.events} @> array[${event}]::text[]`))
    .orderBy(asc(webhookEndpoints.id));
  return rows.map((r) => r.id);
}

export async function countWebhookEndpoints(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(webhookEndpoints).where(eq(webhookEndpoints.tenantId, tenantId));
  return row?.n ?? 0;
}

export async function createWebhookEndpoint(
  input: { tenantId: string; url: string; description?: string; events: string[]; secretEnc: string; createdBy?: string; createdByEmail?: string },
  db: DbOrTx = getDb()
): Promise<{ id: string; events: string[] }> {
  const [row] = await db
    .insert(webhookEndpoints)
    .values({
      id: newId(),
      tenantId: input.tenantId,
      url: input.url,
      description: input.description ?? null,
      events: input.events,
      secretEnc: input.secretEnc,
      createdBy: hex(input.createdBy),
      createdByEmail: input.createdByEmail ?? null,
    })
    .returning({ id: webhookEndpoints.id, events: webhookEndpoints.events });
  return row;
}

export type WebhookEndpointPatch = Partial<{
  url: string;
  description: string;
  events: string[];
  enabled: boolean;
  consecutiveFailures: number;
  disabledReason: string | null;
  secretEnc: string;
}>;

/** Change a clinic's endpoint; null when it is not the clinic's. */
export async function updateWebhookEndpoint(id: string, tenantId: string, set: WebhookEndpointPatch, db: DbOrTx = getDb()): Promise<{ url: string } | null> {
  const where = and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.tenantId, tenantId));
  if (!Object.keys(set).length) {
    const [row] = await db.select({ url: webhookEndpoints.url }).from(webhookEndpoints).where(where).limit(1);
    return row ?? null;
  }
  const [row] = await db.update(webhookEndpoints).set(set).where(where).returning({ url: webhookEndpoints.url });
  return row ?? null;
}

/** Remove a clinic's endpoint. Its deliveries go with it (FK cascade). */
export async function deleteWebhookEndpoint(id: string, tenantId: string, db: DbOrTx = getDb()): Promise<{ url: string } | null> {
  const [row] = await db
    .delete(webhookEndpoints)
    .where(and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.tenantId, tenantId)))
    .returning({ url: webhookEndpoints.url });
  return row ?? null;
}

export async function webhookEndpointState(id: string, tenantId: string, db: DbOrTx = getDb()): Promise<{ enabled: boolean } | null> {
  const [row] = await db
    .select({ enabled: webhookEndpoints.enabled })
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.tenantId, tenantId)))
    .limit(1);
  return row ? { enabled: row.enabled !== false } : null;
}

/** The endpoint a delivery goes to, with its encrypted signing secret. */
export async function endpointForSend(id: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({
      id: webhookEndpoints.id,
      url: webhookEndpoints.url,
      enabled: webhookEndpoints.enabled,
      consecutiveFailures: webhookEndpoints.consecutiveFailures,
      secretEnc: webhookEndpoints.secretEnc,
    })
    .from(webhookEndpoints)
    .where(eq(webhookEndpoints.id, id))
    .limit(1);
  return row ? { ...row, enabled: row.enabled !== false, consecutiveFailures: row.consecutiveFailures ?? 0 } : null;
}

export async function resetEndpointFailures(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(webhookEndpoints).set({ consecutiveFailures: 0 }).where(eq(webhookEndpoints.id, id));
}

/**
 * Count one more failure in a row, and switch the endpoint off when the count reaches
 * `disableAfter`, in one statement.
 */
export async function recordEndpointFailure(id: string, disableAfter: number, reason: string, db: DbOrTx = getDb()): Promise<number> {
  const next = sql`coalesce(${webhookEndpoints.consecutiveFailures}, 0) + 1`;
  const [row] = await db
    .update(webhookEndpoints)
    .set({
      consecutiveFailures: sql`${next}`,
      enabled: sql`case when ${next} >= ${disableAfter} then false else ${webhookEndpoints.enabled} end`,
      disabledReason: sql`case when ${next} >= ${disableAfter} then ${reason} else ${webhookEndpoints.disabledReason} end`,
    })
    .where(eq(webhookEndpoints.id, id))
    .returning({ consecutiveFailures: webhookEndpoints.consecutiveFailures });
  return row?.consecutiveFailures ?? 0;
}

export async function listWebhookEndpoints(tenantId: string, db: DbOrTx = getDb()) {
  const { secretEnc: _secret, ...columns } = getTableColumns(webhookEndpoints);
  return db.select(columns).from(webhookEndpoints).where(eq(webhookEndpoints.tenantId, tenantId)).orderBy(asc(webhookEndpoints.createdAt));
}

// ---------------------------------------------------------------------------------------------
// Webhook deliveries
// ---------------------------------------------------------------------------------------------

export type DeliveryInput = {
  tenantId: string;
  endpointId: string;
  eventId: string;
  event: string;
  body: string;
  attempts: number;
  nextAttemptAt: Date;
};

export async function insertDeliveries(rows: DeliveryInput[], db: DbOrTx = getDb()): Promise<string[]> {
  if (!rows.length) return [];
  const inserted = await db
    .insert(webhookDeliveries)
    .values(rows.map((r) => ({ id: newId(), ...r, status: 'pending' as const })))
    .returning({ id: webhookDeliveries.id });
  return inserted.map((r) => r.id);
}

/**
 * Claim a pending delivery that is due by `dueBy`: its nextAttemptAt moves out to `leaseUntil`,
 * so no other sender takes it. Null when it is not pending or not due.
 */
export async function claimDelivery(id: string, dueBy: Date, leaseUntil: Date, db: DbOrTx = getDb()) {
  if (!hex(id)) return null;
  const [row] = await db
    .update(webhookDeliveries)
    .set({ nextAttemptAt: leaseUntil })
    .where(and(eq(webhookDeliveries.id, id), eq(webhookDeliveries.status, 'pending'), lte(webhookDeliveries.nextAttemptAt, dueBy)))
    .returning({
      id: webhookDeliveries.id,
      endpointId: webhookDeliveries.endpointId,
      event: webhookDeliveries.event,
      body: webhookDeliveries.body,
      attempts: webhookDeliveries.attempts,
    });
  return row ? { ...row, attempts: row.attempts ?? 0 } : null;
}

export async function recordDeliveryAttempt(
  id: string,
  result: {
    status: 'pending' | 'succeeded' | 'failed';
    attempts?: number;
    lastAttemptAt?: Date;
    nextAttemptAt: Date | null;
    responseStatus?: number | null;
    error: string | null;
  },
  db: DbOrTx = getDb()
): Promise<void> {
  await db.update(webhookDeliveries).set(result).where(eq(webhookDeliveries.id, id));
}

export async function deliveryOutcome(id: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({ status: webhookDeliveries.status, responseStatus: webhookDeliveries.responseStatus, error: webhookDeliveries.error })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.id, id))
    .limit(1);
  return row ?? null;
}

/** Put a finished delivery of the clinic back in the queue for one more try now. */
export async function requeueDelivery(id: string, tenantId: string, attempts: number, now: Date, db: DbOrTx = getDb()): Promise<string | null> {
  const [row] = await db
    .update(webhookDeliveries)
    .set({ status: 'pending', attempts, nextAttemptAt: now })
    .where(and(eq(webhookDeliveries.id, id), eq(webhookDeliveries.tenantId, tenantId), inArray(webhookDeliveries.status, ['failed', 'succeeded'])))
    .returning({ id: webhookDeliveries.id });
  return row?.id ?? null;
}

export async function dueDeliveryIds(now: Date, limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const rows = await db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.status, 'pending'), lte(webhookDeliveries.nextAttemptAt, now)))
    .orderBy(asc(webhookDeliveries.nextAttemptAt))
    .limit(limit);
  return rows.map((r) => r.id);
}

/** The clinic's latest deliveries, without their bodies. */
export async function listWebhookDeliveries(tenantId: string, limit = 50, db: DbOrTx = getDb()) {
  const { body: _body, ...columns } = getTableColumns(webhookDeliveries);
  return db.select(columns).from(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenantId)).orderBy(desc(webhookDeliveries.createdAt)).limit(limit);
}

// ---------------------------------------------------------------------------------------------
// Idempotency keys
// ---------------------------------------------------------------------------------------------

type IdemKey = { userId: string; scope: string; key: string };
const idemWhere = (k: IdemKey) =>
  and(eq(idempotencyKeys.userId, k.userId), eq(idempotencyKeys.scope, k.scope), eq(idempotencyKeys.key, k.key));

/**
 * Claim a key: true when this request holds it now. A row past its expiry is treated as gone
 * (Mongo's TTL index used to delete it) and is claimed afresh.
 */
export async function claimIdempotencyKey(k: IdemKey, now: Date, expiresAt: Date, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .insert(idempotencyKeys)
    .values({ id: newId(), ...k, state: 'pending', createdAt: now, expiresAt })
    .onConflictDoUpdate({
      target: [idempotencyKeys.userId, idempotencyKeys.scope, idempotencyKeys.key],
      set: { state: 'pending', statusCode: null, response: null, createdAt: now, expiresAt },
      setWhere: sql`${idempotencyKeys.expiresAt} <= ${now.toISOString()}::timestamptz`,
    })
    .returning({ id: idempotencyKeys.id });
  return rows.length > 0;
}

export async function readIdempotencyKey(k: IdemKey, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({ state: idempotencyKeys.state, statusCode: idempotencyKeys.statusCode, response: idempotencyKeys.response, createdAt: idempotencyKeys.createdAt })
    .from(idempotencyKeys)
    .where(idemWhere(k))
    .limit(1);
  return row ?? null;
}

/** Take over a pending claim made before `abandonedBefore`; one taker wins. */
export async function takeOverIdempotencyKey(k: IdemKey, abandonedBefore: Date, now: Date, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(idempotencyKeys)
    .set({ createdAt: now })
    .where(and(idemWhere(k), eq(idempotencyKeys.state, 'pending'), sql`${idempotencyKeys.createdAt} < ${abandonedBefore.toISOString()}::timestamptz`))
    .returning({ id: idempotencyKeys.id });
  return rows.length === 1;
}

export async function finishIdempotencyKey(k: IdemKey, statusCode: number, response: unknown, db: DbOrTx = getDb()): Promise<void> {
  await db.update(idempotencyKeys).set({ state: 'done', statusCode, response: response ?? null }).where(idemWhere(k));
}

export async function releaseIdempotencyKey(k: IdemKey, db: DbOrTx = getDb()): Promise<void> {
  await db.delete(idempotencyKeys).where(idemWhere(k));
}
