/**
 * The Postgres error behind a failed query. Drizzle wraps the driver's error (postgres.js) in
 * `cause`; both carry `code` (SQLSTATE) and, for constraint errors, `constraint_name`.
 */
export function pgError(error: unknown): { code: string; constraint: string | null } | null {
  for (let e: any = error, depth = 0; e && depth < 3; e = e.cause, depth++) {
    if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) {
      return { code: e.code, constraint: typeof e.constraint_name === 'string' ? e.constraint_name : null };
    }
  }
  return null;
}

export const UNIQUE_VIOLATION = '23505';
export const FOREIGN_KEY_VIOLATION = '23503';
export const CHECK_VIOLATION = '23514';
export const NOT_NULL_VIOLATION = '23502';
