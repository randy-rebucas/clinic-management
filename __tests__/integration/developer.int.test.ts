import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { eq } from 'drizzle-orm';

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {
    throw new Error('outside a request');
  },
}));
vi.mock('@/lib/middleware/rate-limit', () => ({
  consumeRateLimit: vi.fn(async () => ({ allowed: true, count: 1, limit: 120, retryAfter: 60, resetTime: 0 })),
}));
vi.mock('@/lib/encryption', () => ({ encryptData: (s: string) => `enc:${s}`, decryptData: (s: string) => s.replace(/^enc:/, '') }));

const http = vi.hoisted(() => ({ status: 200, sent: [] as Array<{ url: string; body: string }> }));
vi.mock('https', () => ({
  default: {
    request: (url: string, _opts: unknown, onResponse: (res: EventEmitter & { statusCode: number }) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: (b: string) => void; destroy: () => void };
      req.destroy = () => {};
      req.end = (body: string) => {
        http.sent.push({ url, body });
        const res = Object.assign(new EventEmitter(), { statusCode: http.status });
        onResponse(res);
        res.emit('end');
        req.emit('close');
      };
      return req;
    },
  },
}));

import { NextRequest, NextResponse } from 'next/server';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { apiKeys, idempotencyKeys, tenants, webhookDeliveries, webhookEndpoints } from '@/lib/db/schema';
import { generateApiKey, requireApiKey, isApiError, tenantHasApiAccess } from '@/lib/api-keys';
import {
  countActiveApiKeys,
  createApiKey,
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  hasWebhookEndpoint,
  listApiKeys,
  listWebhookDeliveries,
  revokeApiKey,
  updateWebhookEndpoint,
} from '@/lib/data/developer';
import { DISABLE_AFTER_FAILURES, emitWebhookEvent, processDueDeliveries, redeliver, sendTestEvent } from '@/lib/webhooks';
import { withIdempotency } from '@/lib/idempotency';
import { resetDb } from './db';

const db = () => getDb();
const DAY = 86_400_000;

async function tenant(subdomain: string, plan: 'professional' | 'basic' = 'professional', expiresIn = 30 * DAY) {
  const id = newId();
  await db()
    .insert(tenants)
    .values({
      id,
      name: `${subdomain} clinic`,
      subdomain,
      email: `${subdomain}@clinic.ph`,
      subscriptionPlan: plan,
      subscriptionStatus: 'active',
      subscriptionExpiresAt: new Date(Date.now() + expiresIn),
    });
  return id;
}

async function key(tenantId: string, scopes: Array<'patients:read' | 'patients:write'> = ['patients:read']) {
  const g = generateApiKey();
  const row = await createApiKey({ tenantId, name: 'Sync', keyId: g.keyId, secretHash: g.secretHash, preview: g.preview, scopes });
  return { ...g, id: row.id };
}

const apiReq = (k: string) => new NextRequest('https://x.test/api/v1/patients', { headers: { authorization: `Bearer ${k}` } });
const deliveriesOf = (endpointId: string) => db().select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, endpointId));
const endpointRow = async (id: string) => (await db().select().from(webhookEndpoints).where(eq(webhookEndpoints.id, id)))[0];

let T: string;

beforeEach(async () => {
  await resetDb();
  http.status = 200;
  http.sent.length = 0;
  T = await tenant('sunrise');
});
afterAll(closeDb);

describe('API keys', () => {
  it('authenticates a key, checks scope and plan, and stops working once revoked', async () => {
    const k = await key(T);
    const ctx = await requireApiKey(apiReq(k.key), 'patients:read');
    expect(isApiError(ctx)).toBe(false);
    expect(ctx).toMatchObject({ tenantId: T, apiKeyId: k.id, keyId: k.keyId, scopes: ['patients:read'] });

    // lastUsedAt is written without waiting; give it a moment
    await new Promise((r) => setTimeout(r, 100));
    const [stored] = await db().select().from(apiKeys).where(eq(apiKeys.id, k.id));
    expect(stored.lastUsedAt).toBeInstanceOf(Date);

    expect((await requireApiKey(apiReq(k.key), 'patients:write')) as Response).toHaveProperty('status', 403);

    const other = await tenant('other');
    expect(await revokeApiKey(k.id, other)).toBeNull();
    expect(await revokeApiKey(k.id, T)).toMatchObject({ name: 'Sync', preview: k.preview });
    expect(await revokeApiKey(k.id, T)).toBeNull();
    expect(((await requireApiKey(apiReq(k.key), 'patients:read')) as Response).status).toBe(401);
  });

  it('needs a current plan that includes API access', async () => {
    expect(await tenantHasApiAccess(T)).toBe(true);
    expect(await tenantHasApiAccess(await tenant('basic', 'basic'))).toBe(false);
    expect(await tenantHasApiAccess(await tenant('lapsed', 'professional', -DAY))).toBe(false);
    await db().update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, T));
    expect(await tenantHasApiAccess(T)).toBe(false);
    expect(await tenantHasApiAccess('not-an-id')).toBe(false);
  });

  it('lists active keys first, newest first, and counts only active ones', async () => {
    const a = await key(T);
    await new Promise((r) => setTimeout(r, 5));
    const b = await key(T);
    await new Promise((r) => setTimeout(r, 5));
    const c = await key(T);
    await revokeApiKey(c.id, T);
    expect((await listApiKeys(T)).map((k) => k.id)).toEqual([b.id, a.id, c.id]);
    expect(await countActiveApiKeys(T)).toBe(2);
  });
});

describe('webhooks', () => {
  async function endpoint(events = ['appointment.created']) {
    const row = await createWebhookEndpoint({ tenantId: T, url: 'https://hooks.example.com/in', events, secretEnc: 'enc:whsec_abc' });
    return row.id;
  }

  it('queues and sends a delivery to each subscribed, enabled endpoint', async () => {
    const e1 = await endpoint();
    const e2 = await endpoint(['invoice.paid']);
    expect(await hasWebhookEndpoint(T, 'appointment.created')).toBe(true);
    expect(await hasWebhookEndpoint(T, 'patient.created')).toBe(false);

    await emitWebhookEvent(T, 'appointment.created', { id: 'a1' });
    const [d] = await deliveriesOf(e1);
    expect(d).toMatchObject({ status: 'succeeded', attempts: 1, responseStatus: 200, nextAttemptAt: null, error: null });
    expect(JSON.parse(d.body)).toMatchObject({ type: 'appointment.created', data: { object: { id: 'a1' } } });
    expect(await deliveriesOf(e2)).toHaveLength(0);
    expect(http.sent).toHaveLength(1);

    // the list leaves the body out
    const [listed] = await listWebhookDeliveries(T);
    expect(listed).not.toHaveProperty('body');
  });

  it('schedules a retry, and the cron sends it once due', async () => {
    const e = await endpoint();
    http.status = 500;
    await emitWebhookEvent(T, 'appointment.created', { id: 'a1' });
    let [d] = await deliveriesOf(e);
    expect(d).toMatchObject({ status: 'pending', attempts: 1, responseStatus: 500, error: 'HTTP 500' });
    expect(d.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await endpointRow(e)).consecutiveFailures).toBe(1);

    expect((await processDueDeliveries()).attempted).toBe(0);
    await db().update(webhookDeliveries).set({ nextAttemptAt: new Date(Date.now() - 60_000) }).where(eq(webhookDeliveries.id, d.id));
    http.status = 204;
    expect(await processDueDeliveries()).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    [d] = await deliveriesOf(e);
    expect(d).toMatchObject({ status: 'succeeded', attempts: 2, responseStatus: 204, error: null });
    expect((await endpointRow(e)).consecutiveFailures).toBe(0);
  });

  it('switches an endpoint off after too many failures in a row', async () => {
    const e = await endpoint();
    await db().update(webhookEndpoints).set({ consecutiveFailures: DISABLE_AFTER_FAILURES - 1 }).where(eq(webhookEndpoints.id, e));
    http.status = 503;
    await emitWebhookEvent(T, 'appointment.created', { id: 'a1' });
    const row = await endpointRow(e);
    expect(row).toMatchObject({ enabled: false, consecutiveFailures: DISABLE_AFTER_FAILURES });
    expect(row.disabledReason).toMatch(/Turned off after/);
    expect(await hasWebhookEndpoint(T, 'appointment.created')).toBe(false);
  });

  it('sends a test ping and redelivers a finished delivery once', async () => {
    const e = await endpoint();
    expect(await sendTestEvent(T, e)).toEqual({ status: 'succeeded', responseStatus: 200, error: null });

    http.status = 404;
    const [d] = await deliveriesOf(e);
    expect(await redeliver(await tenant('other'), d.id)).toBeNull();
    expect(await redeliver(T, d.id)).toEqual({ status: 'failed', responseStatus: 404, error: 'HTTP 404' });
  });

  it('only changes or removes the clinic’s own endpoints; removing drops the deliveries', async () => {
    const e = await endpoint();
    const other = await tenant('other');
    expect(await updateWebhookEndpoint(e, other, { enabled: false })).toBeNull();
    expect(await updateWebhookEndpoint(e, T, { events: ['invoice.paid'], description: 'Books' })).toEqual({ url: 'https://hooks.example.com/in' });
    expect(await updateWebhookEndpoint(e, T, {})).toEqual({ url: 'https://hooks.example.com/in' });

    await emitWebhookEvent(T, 'invoice.paid', { id: 'i1' });
    expect(await deliveriesOf(e)).toHaveLength(1);
    expect(await deleteWebhookEndpoint(e, other)).toBeNull();
    expect(await deleteWebhookEndpoint(e, T)).toEqual({ url: 'https://hooks.example.com/in' });
    expect(await deliveriesOf(e)).toHaveLength(0);
  });

  it('queues nothing when the plan lost webhooks', async () => {
    const e = await endpoint();
    await db().update(tenants).set({ subscriptionPlan: 'basic' }).where(eq(tenants.id, T));
    await emitWebhookEvent(T, 'appointment.created', { id: 'a1' });
    expect(await deliveriesOf(e)).toHaveLength(0);
  });
});

describe('withIdempotency', () => {
  const USER = newId();
  const req = () => new NextRequest('https://x.test/api/x', { method: 'POST', headers: { 'idempotency-key': 'abcdef12-3456' } });
  const created = (id: string) => async () => NextResponse.json({ success: true, data: { id } }, { status: 201 });

  it('runs once and replays the stored answer', async () => {
    const first = await withIdempotency(req(), USER, 'rep-visit', created('v1'));
    expect(first.status).toBe(201);
    const handler = vi.fn(created('v2'));
    const again = await withIdempotency(req(), USER, 'rep-visit', handler);
    expect(handler).not.toHaveBeenCalled();
    expect(again.status).toBe(201);
    expect(again.headers.get('Idempotent-Replay')).toBe('true');
    expect((await again.json()).data.id).toBe('v1');

    // another scope or user is a different key
    expect(((await (await withIdempotency(req(), USER, 'rep-delivery', created('d1'))).json()) as any).data.id).toBe('d1');
    expect(((await (await withIdempotency(req(), newId(), 'rep-visit', created('v3'))).json()) as any).data.id).toBe('v3');
  });

  it('answers 409 while running, takes over an abandoned claim, and frees the key on failure', async () => {
    let release!: () => void;
    const slow = withIdempotency(req(), USER, 'rep-visit', () => new Promise((r) => (release = () => r(NextResponse.json({ success: true })))));
    await new Promise((r) => setTimeout(r, 50));
    expect((await withIdempotency(req(), USER, 'rep-visit', created('x'))).status).toBe(409);
    release();
    await slow;

    // an abandoned pending claim (over a minute old) is taken over
    await db().update(idempotencyKeys).set({ state: 'pending', createdAt: new Date(Date.now() - 2 * 60_000) });
    expect((await withIdempotency(req(), USER, 'rep-visit', created('v9'))).status).toBe(201);

    await resetDb();
    const failed = await withIdempotency(req(), USER, 'rep-visit', async () => NextResponse.json({ success: false }, { status: 400 }));
    expect(failed.status).toBe(400);
    expect(await db().select().from(idempotencyKeys)).toHaveLength(0);
  });

  it('treats an expired key as unused', async () => {
    await withIdempotency(req(), USER, 'rep-visit', created('old'));
    await db().update(idempotencyKeys).set({ expiresAt: new Date(Date.now() - 60_000) });
    const res = await withIdempotency(req(), USER, 'rep-visit', created('new'));
    expect(res.headers.get('Idempotent-Replay')).toBeNull();
    expect((await res.json()).data.id).toBe('new');
  });
});
