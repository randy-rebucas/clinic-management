import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/api-keys', () => ({ tenantHasApiAccess: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/encryption', () => ({ encryptData: (s: string) => `enc:${s}`, decryptData: (s: string) => s.replace(/^enc:/, '') }));
vi.mock('@/lib/data/developer', () => ({
  claimDelivery: vi.fn(),
  endpointForSend: vi.fn(),
  recordDeliveryAttempt: vi.fn(),
  resetEndpointFailures: vi.fn(),
  recordEndpointFailure: vi.fn(),
}));

let nextStatus = 200;
const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
vi.mock('https', () => ({
  default: {
    request: vi.fn((url: string, opts: { headers: Record<string, string> }, onResponse: (res: EventEmitter & { statusCode: number }) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: (b: string) => void; destroy: () => void };
      req.destroy = () => {};
      req.end = (body: string) => {
        sent.push({ url, headers: opts.headers, body });
        const res = Object.assign(new EventEmitter(), { statusCode: nextStatus });
        onResponse(res);
        res.emit('end');
        req.emit('close');
      };
      return req;
    }),
  },
}));

import { claimDelivery, endpointForSend, recordDeliveryAttempt, recordEndpointFailure } from '@/lib/data/developer';
import { attemptDelivery, MAX_ATTEMPTS, RETRY_BACKOFF_MIN, DISABLE_AFTER_FAILURES, signPayload } from '@/lib/webhooks';

function delivery(attempts = 0) {
  vi.mocked(claimDelivery).mockResolvedValue({ id: 'd1', endpointId: 'e1', event: 'appointment.created', body: '{"id":"evt_1"}', attempts });
}
function endpoint(consecutiveFailures = 0) {
  vi.mocked(endpointForSend).mockResolvedValue({ id: 'e1', url: 'https://hooks.example.com/x', enabled: true, secretEnc: 'enc:whsec_abc', consecutiveFailures });
}
const lastSet = () => vi.mocked(recordDeliveryAttempt).mock.calls.at(-1)![1] as Record<string, any>;

describe('attemptDelivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sent.length = 0;
    nextStatus = 200;
  });

  it('skips a delivery another sender has claimed', async () => {
    vi.mocked(claimDelivery).mockResolvedValue(null);
    expect(await attemptDelivery('d1')).toBe('skipped');
    expect(sent).toHaveLength(0);
  });

  it('signs the exact body and marks a 2xx as delivered', async () => {
    delivery();
    endpoint();
    expect(await attemptDelivery('d1')).toBe('succeeded');
    const { headers, body } = sent[0];
    expect(body).toBe('{"id":"evt_1"}');
    const t = Number(headers['MCS-Signature'].match(/t=(\d+)/)![1]);
    expect(headers['MCS-Signature']).toBe(signPayload('whsec_abc', body, t));
    expect(headers['MCS-Event']).toBe('appointment.created');
    expect(lastSet()).toMatchObject({ status: 'succeeded', attempts: 1, nextAttemptAt: null });
  });

  it('schedules a retry on the backoff after a failure', async () => {
    delivery(1);
    endpoint();
    nextStatus = 500;
    const before = Date.now();
    expect(await attemptDelivery('d1')).toBe('pending');
    const set = lastSet();
    expect(set).toMatchObject({ status: 'pending', attempts: 2, responseStatus: 500, error: 'HTTP 500' });
    const wait = (set.nextAttemptAt as Date).getTime() - before;
    expect(wait).toBeGreaterThanOrEqual(RETRY_BACKOFF_MIN[1] * 60_000 - 1000);
    expect(wait).toBeLessThan(RETRY_BACKOFF_MIN[1] * 60_000 + 5000);
  });

  it('gives up after the last attempt', async () => {
    delivery(MAX_ATTEMPTS - 1);
    endpoint();
    nextStatus = 410;
    expect(await attemptDelivery('d1')).toBe('failed');
    expect(lastSet()).toMatchObject({ status: 'failed', nextAttemptAt: null });
  });

  it('switches the endpoint off after too many failures in a row', async () => {
    delivery();
    endpoint(DISABLE_AFTER_FAILURES - 1);
    nextStatus = 503;
    await attemptDelivery('d1');
    expect(recordEndpointFailure).toHaveBeenCalledWith('e1', DISABLE_AFTER_FAILURES, expect.stringContaining('Turned off'));
  });
});
