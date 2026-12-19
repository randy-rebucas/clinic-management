import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import { maintenanceState, retryAfterSeconds, MAINTENANCE_BYPASS_COOKIE } from '@/lib/maintenance';

const TOKEN = 'bypass-token-0123456789abcdef';

function request(method: string, path: string, headers: Record<string, string> = {}) {
  return new NextRequest(`https://clinic.myclinicsoft.test${path}`, {
    method,
    headers: new Headers({ host: 'clinic.myclinicsoft.test', origin: 'https://clinic.myclinicsoft.test', ...headers }),
  });
}

function on(extra: Record<string, string> = {}) {
  vi.stubEnv('MAINTENANCE_MODE', '1');
  vi.stubEnv('MAINTENANCE_BYPASS_TOKEN', TOKEN);
  vi.stubEnv('CRON_SECRET', 'cron-secret');
  vi.stubEnv('ROOT_DOMAIN', 'myclinicsoft.test');
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
}

afterEach(() => vi.unstubAllEnvs());

describe('maintenance mode', () => {
  it('is off unless MAINTENANCE_MODE says so', () => {
    vi.stubEnv('MAINTENANCE_MODE', '');
    expect(proxy(request('GET', '/dashboard')).status).toBe(200);
    expect(proxy(request('POST', '/api/patients')).status).toBe(200);
    expect(maintenanceState({ MAINTENANCE_MODE: 'true' }).on).toBe(true);
    expect(maintenanceState({ MAINTENANCE_MODE: '0' }).on).toBe(false);
  });

  it('answers pages with the notice and everything else with JSON 503', async () => {
    on({ MAINTENANCE_UNTIL: new Date(Date.now() + 30 * 60_000).toISOString() });
    const page = proxy(request('GET', '/dashboard'));
    expect(page.status).toBe(503);
    expect(page.headers.get('content-type')).toMatch(/text\/html/);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(Number(page.headers.get('retry-after'))).toBeGreaterThan(1700);
    expect(await page.text()).toMatch(/We’ll be right back[\s\S]*Philippine time/);

    for (const req of [
      request('GET', '/api/patients'),
      request('POST', '/api/patients'),
      request('POST', '/patients', { 'next-action': 'abc' }),
      request('GET', '/patients', { rsc: '1' }),
      request('POST', '/api/paymongo/webhook'),
      request('GET', '/api/cron/reminders', { authorization: 'Bearer cron-secret' }),
      request('GET', '/api/health'),
    ]) {
      const res = proxy(req);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ success: false, code: 'MAINTENANCE' });
    }
  });

  it('lets the bypass header and cookie through', () => {
    on();
    expect(proxy(request('POST', '/api/patients', { 'x-maintenance-bypass': TOKEN })).status).toBe(200);
    expect(proxy(request('GET', '/dashboard', { cookie: `${MAINTENANCE_BYPASS_COOKIE}=${TOKEN}` })).status).toBe(200);
    expect(proxy(request('GET', '/dashboard', { cookie: `${MAINTENANCE_BYPASS_COOKIE}=wrong-token-0123456789abcdef` })).status).toBe(503);
    // Cron auth still applies to a bypassed request.
    expect(proxy(request('GET', '/api/cron/reminders', { 'x-maintenance-bypass': TOKEN })).status).toBe(401);
  });

  it('trades the query parameter for a root-domain cookie and drops it from the address', () => {
    on();
    const res = proxy(request('GET', `/patients?q=1&maintenance_bypass=${TOKEN}`));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('https://clinic.myclinicsoft.test/patients?q=1');
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${MAINTENANCE_BYPASS_COOKIE}=${TOKEN}`);
    expect(cookie).toMatch(/Domain=\.?myclinicsoft\.test/i);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
  });

  it('has no bypass with a short or missing token', () => {
    on({ MAINTENANCE_BYPASS_TOKEN: 'short' });
    expect(proxy(request('GET', '/dashboard?maintenance_bypass=short')).status).toBe(503);
    expect(proxy(request('GET', '/dashboard', { 'x-maintenance-bypass': 'short' })).status).toBe(503);
  });

  it('escapes the custom message and bounds Retry-After', async () => {
    on({ MAINTENANCE_MESSAGE: '<script>x</script> Upgrade' });
    const html = await proxy(request('GET', '/')).text();
    expect(html).not.toContain('<script>x');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt; Upgrade');
    const now = new Date('2026-12-20T12:00:00Z');
    expect(retryAfterSeconds(maintenanceState({ MAINTENANCE_UNTIL: '2026-12-20T15:00:00Z' }), now)).toBe(3600);
    expect(retryAfterSeconds(maintenanceState({ MAINTENANCE_UNTIL: '2026-12-20T11:00:00Z' }), now)).toBe(60);
    expect(retryAfterSeconds(maintenanceState({}), now)).toBe(600);
  });
});
