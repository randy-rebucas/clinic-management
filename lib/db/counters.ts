import { sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from './index';
import { counters } from './schema';
import { newId } from './ids';

/**
 * Postgres version of lib/counters.ts `nextSequence`, same signature and behavior.
 *
 * The first call for a (tenant, key) pair inserts `seed() + 1`; later calls increment.
 * One INSERT ... ON CONFLICT statement, so it is atomic without the duplicate-key retry
 * the Mongo version needs. `seed` only runs when the counter row doesn't exist yet.
 */
export async function nextSequence(
  tenantId: string | null | undefined,
  key: string,
  seed?: () => Promise<number>,
  db: DbOrTx = getDb()
): Promise<number> {
  const tid = tenantId ? String(tenantId) : null;

  const bumped = await db.execute<{ seq: number }>(sql`
    UPDATE ${counters} SET seq = seq + 1, updated_at = now()
    WHERE tenant_id IS NOT DISTINCT FROM ${tid} AND key = ${key}
    RETURNING seq`);
  if (bumped.length) return Number(bumped[0].seq);

  const start = seed ? Math.max(0, await seed()) : 0;
  const rows = await db.execute<{ seq: number }>(sql`
    INSERT INTO ${counters} (id, tenant_id, key, seq)
    VALUES (${newId()}, ${tid}, ${key}, ${start + 1})
    ON CONFLICT (tenant_id, key) DO UPDATE SET seq = ${counters.seq} + 1, updated_at = now()
    RETURNING seq`);
  return Number(rows[0].seq);
}

/** Format a sequence as e.g. APT-000123 (copied from lib/counters.ts so this file never loads Mongoose). */
export function formatCode(prefix: string, seq: number, width = 6): string {
  return `${prefix}-${String(seq).padStart(width, '0')}`;
}
