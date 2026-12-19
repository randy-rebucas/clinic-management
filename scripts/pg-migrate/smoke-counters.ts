/** Smoke test for lib/db/counters.ts against local Docker Postgres. Run: pnpm tsx scripts/pg-migrate/smoke-counters.ts */
import { config } from 'dotenv';
config({ path: '.env.local' });

async function main() {
  const { nextSequence } = await import('../../lib/db/counters');
  const { getDb, closeDb } = await import('../../lib/db');
  const { sql } = await import('drizzle-orm');
  const db = getDb();
  await db.execute(sql`DELETE FROM counters WHERE key LIKE 'smoke-%'`);

  const tenant = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const seeded = await nextSequence(tenant, 'smoke-seed', async () => 41);
  const nullA = await nextSequence(null, 'smoke-global');
  const nullB = await nextSequence(null, 'smoke-global');
  // 50 concurrent first-time callers on a fresh key: every number 1..50 exactly once.
  const many = await Promise.all(Array.from({ length: 50 }, () => nextSequence(tenant, 'smoke-race')));
  const sorted = [...many].sort((a, b) => a - b);
  const ok = sorted.every((n, i) => n === i + 1);

  console.log({ seeded, nullA, nullB, raceUnique: ok, raceMax: sorted.at(-1) });
  await db.execute(sql`DELETE FROM counters WHERE key LIKE 'smoke-%'`);
  await closeDb();
  if (seeded !== 42 || nullA !== 1 || nullB !== 2 || !ok) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
