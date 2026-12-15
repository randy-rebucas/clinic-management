import 'server-only';

import { sql } from 'drizzle-orm';
import { getDb } from '@/lib/db';

/** Kept by a reset: the platform-wide specialty list and the platform's own configuration. */
const KEPT_TABLES = ['specializations', 'platform_settings'];

export async function anyClinicExists(): Promise<boolean> {
  const rows = (await getDb().execute(sql`select 1 from tenants limit 1`)) as unknown as unknown[];
  return rows.length > 0;
}

/** Whether the database answers at all; throws the driver's error when it doesn't. */
export async function pingDatabase(): Promise<void> {
  await getDb().execute(sql`select 1`);
}

/** Roles across every clinic: none means a fresh or reset database. */
export async function countAllRoles(): Promise<number> {
  const [row] = (await getDb().execute(sql`select count(*)::int as n from roles`)) as unknown as { n: number }[];
  return Number(row?.n ?? 0);
}

/**
 * Empty every table in the public schema except KEPT_TABLES, in one transaction. Returns the
 * row count each table had (tables that were already empty are left out).
 */
export async function wipeAllTables(): Promise<Record<string, number>> {
  return getDb().transaction(async (tx) => {
    const tables = ((await tx.execute(
      sql`select tablename from pg_tables where schemaname = 'public' order by tablename`
    )) as unknown as Array<{ tablename: string }>)
      .map((t) => t.tablename)
      .filter((t) => !KEPT_TABLES.includes(t));
    const results: Record<string, number> = {};
    for (const table of tables) {
      const [{ n }] = (await tx.execute(sql`select count(*)::int as n from ${sql.identifier(table)}`)) as unknown as Array<{ n: number }>;
      if (n) results[table] = n;
    }
    if (tables.length) await tx.execute(sql`truncate ${sql.join(tables.map((t) => sql.identifier(t)), sql`, `)}`);
    return results;
  });
}
