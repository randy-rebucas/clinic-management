import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHmac } from 'crypto';

vi.mock('server-only', () => ({}));

import { handleLabResultWebhook, verifyWebhookSignature } from '@/lib/lab-integration';

const SECRET = 'lab-secret';
const BODY = '{"requestId":"R1","results":{"k":"3.2"}}';
const sign = (data: string) => `sha256=${createHmac('sha256', SECRET).update(data).digest('hex')}`;
const now = 1_800_000_000_000;
const ts = String(now / 1000);

describe('a partner result\'s abnormal flags', () => {
  const read = (abnormalFlags: unknown) => handleLabResultWebhook({} as any, { requestId: 'R1', results: { wbc: 7 }, abnormalFlags });

  it('takes a map of text, and an empty list or nothing as no flags', async () => {
    expect((await read({ wbc: 'high' }))?.abnormalFlags).toEqual({ wbc: 'high' });
    for (const none of [undefined, null, []]) expect(await read(none)).toMatchObject({ abnormalFlags: undefined });
  });

  it('refuses anything else', async () => {
    for (const bad of ['high', 3, ['high'], { wbc: 1 }, { wbc: { flag: 'high' } }]) expect(await read(bad)).toBeNull();
  });
});

describe('lab webhook signature', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('accepts a fresh timestamped signature', () => {
    expect(verifyWebhookSignature(BODY, { signature: sign(`${ts}.${BODY}`), timestamp: ts }, SECRET, now)).toBe(true);
  });

  it('refuses a replay outside the 5-minute window', () => {
    const later = now + 6 * 60 * 1000;
    expect(verifyWebhookSignature(BODY, { signature: sign(`${ts}.${BODY}`), timestamp: ts }, SECRET, later)).toBe(false);
  });

  it('refuses a timestamp the signature does not cover', () => {
    const other = String(now / 1000 + 1);
    expect(verifyWebhookSignature(BODY, { signature: sign(`${ts}.${BODY}`), timestamp: other }, SECRET, now)).toBe(false);
  });

  it('refuses the old body-only signature unless legacy mode is on', () => {
    expect(verifyWebhookSignature(BODY, { signature: sign(BODY), timestamp: null }, SECRET, now)).toBe(false);
    vi.stubEnv('LAB_WEBHOOK_LEGACY_SIGNATURES', 'true');
    expect(verifyWebhookSignature(BODY, { signature: sign(BODY), timestamp: null }, SECRET, now)).toBe(true);
  });

  it('refuses another secret', () => {
    const forged = `sha256=${createHmac('sha256', 'other').update(`${ts}.${BODY}`).digest('hex')}`;
    expect(verifyWebhookSignature(BODY, { signature: forged, timestamp: ts }, SECRET, now)).toBe(false);
  });
});

describe('labsWithOwnWebhookSecret', () => {
  it('lists only labs that sign with their own secret', async () => {
    const { labsWithOwnWebhookSecret } = await import('@/lib/lab-integration');
    const prev = process.env.LAB_INTEGRATIONS;
    process.env.LAB_INTEGRATIONS = JSON.stringify([
      { labCode: 'ACME', webhookSecret: 's1' },
      { labCode: 'SHARED' },
    ]);
    try {
      expect(labsWithOwnWebhookSecret()).toEqual(['ACME']);
      process.env.LAB_INTEGRATIONS = 'not json';
      expect(labsWithOwnWebhookSecret()).toEqual([]);
    } finally {
      process.env.LAB_INTEGRATIONS = prev;
    }
  });
});
