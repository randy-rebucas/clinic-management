import { NextResponse, type NextRequest } from 'next/server';
import { safeEqual } from '@/lib/cron-auth';

/**
 * Maintenance mode, for the PostgreSQL cutover (docs/POSTGRES_CUTOVER.md) and any later window
 * where the database must not change.
 *
 * Read by proxy.ts on every request, so it imports nothing that touches a database. Settings are
 * environment variables, fixed per Vercel deployment (change them, then redeploy or promote):
 *
 *   MAINTENANCE_MODE=1                  turn it on
 *   MAINTENANCE_UNTIL=2026-12-20T13:15:00Z   optional: when we expect to be back (shown, and sent
 *                                       as Retry-After)
 *   MAINTENANCE_MESSAGE="..."           optional: replaces the default sentence
 *   MAINTENANCE_BYPASS_TOKEN=<24+ chars> optional: lets the operator through to smoke-test
 *
 * While on, every request answers 503 (pages: a static notice; APIs, server actions, crons and
 * webhooks: JSON with code MAINTENANCE), so nothing writes to the database. Crons are skipped
 * until it is off; webhook senders see a 503 and may retry. The mobile apps treat 503 as
 * "unavailable" and keep their sessions.
 *
 * Bypass, when MAINTENANCE_BYPASS_TOKEN is set: open any page with ?maintenance_bypass=<token>
 * once (sets a cookie for this browser, 6 hours, every clinic subdomain), or send the header
 * `x-maintenance-bypass: <token>` (curl, a preview of the mobile apps).
 */

export const MAINTENANCE_BYPASS_COOKIE = 'mcs_maintenance_bypass';
export const MAINTENANCE_BYPASS_PARAM = 'maintenance_bypass';
export const MAINTENANCE_BYPASS_HEADER = 'x-maintenance-bypass';
const BYPASS_COOKIE_MAX_AGE = 6 * 60 * 60;
/** A shorter token is ignored (no bypass): it would be guessable. */
const MIN_BYPASS_TOKEN_LENGTH = 24;

const DEFAULT_MESSAGE = 'MyClinicSoft is being upgraded. Your records are safe; nothing is lost.';

export interface MaintenanceState {
  on: boolean;
  until: Date | null;
  message: string;
  bypassToken: string | null;
}

type Env = Record<string, string | undefined>;

export function maintenanceState(env: Env = process.env): MaintenanceState {
  const flag = (env.MAINTENANCE_MODE ?? '').trim().toLowerCase();
  const until = env.MAINTENANCE_UNTIL ? new Date(env.MAINTENANCE_UNTIL) : null;
  const token = env.MAINTENANCE_BYPASS_TOKEN?.trim() ?? '';
  return {
    on: flag === '1' || flag === 'true' || flag === 'on',
    until: until && !Number.isNaN(until.getTime()) ? until : null,
    message: env.MAINTENANCE_MESSAGE?.trim() || DEFAULT_MESSAGE,
    bypassToken: token.length >= MIN_BYPASS_TOKEN_LENGTH ? token : null,
  };
}

/** Seconds a client should wait: until the expected end (at least 1 min, at most 1 h), else 10 min. */
export function retryAfterSeconds(state: MaintenanceState, now = new Date()): number {
  if (!state.until) return 600;
  const s = Math.ceil((state.until.getTime() - now.getTime()) / 1000);
  return Math.min(3600, Math.max(60, s));
}

/** How the request may pass: by the cookie or header, by the one-time query parameter, or not. */
export function maintenanceBypass(request: NextRequest, state: MaintenanceState): 'cookie' | 'header' | 'param' | null {
  const token = state.bypassToken;
  if (!token) return null;
  const cookie = request.cookies.get(MAINTENANCE_BYPASS_COOKIE)?.value;
  if (cookie && safeEqual(cookie, token)) return 'cookie';
  const header = request.headers.get(MAINTENANCE_BYPASS_HEADER);
  if (header && safeEqual(header, token)) return 'header';
  const param = request.nextUrl.searchParams.get(MAINTENANCE_BYPASS_PARAM);
  if (param && safeEqual(param, token)) return 'param';
  return null;
}

/**
 * The answer to ?maintenance_bypass=<token>: the same address without it, with the bypass cookie
 * set for the root domain (so every clinic subdomain lets this browser through).
 */
export function bypassRedirect(request: NextRequest, state: MaintenanceState, rootDomain: string | null): NextResponse {
  const url = request.nextUrl.clone();
  url.searchParams.delete(MAINTENANCE_BYPASS_PARAM);
  const response = NextResponse.redirect(url, 303);
  const hostname = request.nextUrl.hostname.toLowerCase();
  const onRoot = !!rootDomain && (hostname === rootDomain || hostname.endsWith(`.${rootDomain}`));
  response.cookies.set(MAINTENANCE_BYPASS_COOKIE, state.bypassToken!, {
    httpOnly: true,
    secure: request.nextUrl.protocol === 'https:',
    sameSite: 'lax',
    path: '/',
    maxAge: BYPASS_COOKIE_MAX_AGE,
    ...(onRoot ? { domain: `.${rootDomain}` } : {}),
  });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** "9:15 PM" in Philippine time, or null. */
function backBy(state: MaintenanceState): string | null {
  if (!state.until) return null;
  return new Intl.DateTimeFormat('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' }).format(state.until);
}

/** A self-contained page (no scripts, no assets), refreshed every minute. */
export function maintenancePage(state: MaintenanceState, now = new Date()): string {
  const time = backBy(state);
  const later = state.until && state.until.getTime() > now.getTime();
  const when = time
    ? later
      ? `We expect to be back by <strong>${escapeHtml(time)}</strong> (Philippine time).`
      : 'We are finishing up and will be back shortly.'
    : 'We will be back shortly.';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60">
<meta name="robots" content="noindex">
<title>Back soon · MyClinicSoft</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f8f8;
    font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #12303a; }
  main { max-width: 30rem; margin: 1.5rem; padding: 2rem; background: #fff; border: 1px solid #d5e5e5; border-radius: 12px; }
  .brand { margin: 0 0 1.25rem; font-size: .875rem; font-weight: 600; letter-spacing: .02em; color: #0f766e; }
  h1 { margin: 0 0 .75rem; font-size: 1.5rem; line-height: 1.25; }
  p { margin: 0 0 .75rem; }
  .note { margin-top: 1.25rem; font-size: .875rem; color: #4b6470; }
</style>
</head>
<body>
<main>
  <p class="brand">MyClinicSoft</p>
  <h1>We’ll be right back</h1>
  <p>${escapeHtml(state.message)}</p>
  <p>${when}</p>
  <p class="note">This page checks again every minute. If you were in the middle of something, it was not saved; please enter it again once we’re back.</p>
</main>
</body>
</html>`;
}

/** 503 for a request that may not pass: JSON for APIs and server actions, the page otherwise. */
export function maintenanceResponse(request: NextRequest, state: MaintenanceState, now = new Date()): NextResponse {
  const headers = {
    'Retry-After': String(retryAfterSeconds(state, now)),
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
  };
  const wantsPage =
    (request.method === 'GET' || request.method === 'HEAD') &&
    !request.nextUrl.pathname.startsWith('/api/') &&
    !request.headers.has('next-action') &&
    !request.headers.has('rsc');
  if (wantsPage) {
    return new NextResponse(request.method === 'HEAD' ? null : maintenancePage(state, now), {
      status: 503,
      headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
  return NextResponse.json(
    {
      success: false,
      code: 'MAINTENANCE',
      error: 'MyClinicSoft is being upgraded. Please try again in a few minutes.',
      until: state.until?.toISOString() ?? null,
    },
    { status: 503, headers }
  );
}
