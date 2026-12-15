import { NextResponse } from 'next/server';

/**
 * Query-input and clinic-scope helpers shared by the patient `/api/patients/me/*` routes and the
 * patient booking routes (`/api/patients/appointments`). Pure functions: no DB access. Ids are
 * lowercase 24-hex strings (Postgres ids).
 */

type SessionLike = { tid?: string | null } | null | undefined;

const HEX_ID = /^[0-9a-fA-F]{24}$/;
const ids = (values: unknown[] | null | undefined): string[] => (values ?? []).filter(Boolean).map((v) => String(v).toLowerCase());

/**
 * The clinic a patient session is bound to, when it is bound to one (a token signed in through a
 * clinic carries `tid`). Undefined for clinic-agnostic sessions.
 */
export function sessionTenantId(session: SessionLike): string | undefined {
  const tid: unknown = session?.tid;
  return typeof tid === 'string' && HEX_ID.test(tid) ? tid.toLowerCase() : undefined;
}

/**
 * The clinics this session may see records of: the patient's clinics, narrowed to the session's
 * clinic when the session carries one.
 *
 * Returns `null` when nothing restricts the query (a legacy patient with no clinic list and a
 * clinic-agnostic session). An empty array means "no clinic in scope": match nothing.
 */
export function scopedTenantIds(patientTenantIds: unknown[] | null | undefined, session: SessionLike): string[] | null {
  const own = ids(patientTenantIds);
  const tid = sessionTenantId(session);
  if (!tid) return own.length > 0 ? own : null;
  if (own.length === 0) return [tid];
  return own.filter((id) => id === tid);
}

/**
 * Strict variant for writes (booking, cancelling): only clinics the patient is registered at,
 * narrowed to the session's clinic when it carries one. Never unrestricted; may be empty.
 */
export function memberTenantIds(patientTenantIds: unknown[] | null | undefined, session: SessionLike): string[] {
  const own = ids(patientTenantIds);
  const tid = sessionTenantId(session);
  return tid ? own.filter((id) => id === tid) : own;
}

export type TenantScopeResult = { ok: true; scope: string[] | null } | { ok: false; response: NextResponse };

/**
 * Clinic scope for a list route, honouring an optional `tenantId` query param:
 * - malformed `tenantId` → 400
 * - `tenantId` outside the session's clinic scope → 403 (never silently widened or emptied)
 * - otherwise the param narrows the scope to that clinic; without it the whole scope applies
 *   (`null`: unrestricted).
 */
export function resolveTenantScope(
  patientTenantIds: unknown[] | null | undefined,
  session: SessionLike,
  requested: string | null | undefined
): TenantScopeResult {
  const scope = scopedTenantIds(patientTenantIds, session);
  const param = requested?.trim();
  if (!param) return { ok: true, scope };
  if (!HEX_ID.test(param)) {
    return { ok: false, response: NextResponse.json({ success: false, error: 'Invalid tenantId.' }, { status: 400 }) };
  }
  const id = param.toLowerCase();
  if (scope !== null && !scope.includes(id)) {
    return {
      ok: false,
      response: NextResponse.json({ success: false, error: 'Not available for this clinic.' }, { status: 403 }),
    };
  }
  return { ok: true, scope: [id] };
}

const MAX_PAGE = 10_000;

/** A positive integer from a query value, or `fallback` when it is missing or not a number. */
function positiveInt(raw: string | null | undefined, fallback: number): number {
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/**
 * `page` / `limit` from the query string, clamped: never NaN, page in [1, 10000], limit in
 * [1, maxLimit] (a non-numeric limit falls back to the route's default).
 */
export function parsePagination(
  searchParams: URLSearchParams,
  { defaultLimit, maxLimit }: { defaultLimit: number; maxLimit: number }
): { page: number; limit: number; skip: number } {
  const page = Math.min(MAX_PAGE, positiveInt(searchParams.get('page'), 1));
  const limit = Math.min(maxLimit, positiveInt(searchParams.get('limit'), defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}
