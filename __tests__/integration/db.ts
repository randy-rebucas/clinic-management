import { sql } from 'drizzle-orm';
import { getDb } from '@/lib/db';

/** Empty every table (between tests). Cheap enough for 126 small tables. */
export async function resetDb() {
  for (let attempt = 1; ; attempt++) {
    try {
      await getDb().execute(sql`
        DO $$ DECLARE r record; BEGIN
          EXECUTE (SELECT 'TRUNCATE ' || string_agg(format('%I', tablename), ', ') || ' CASCADE'
                   FROM pg_tables WHERE schemaname = 'public');
        END $$`);
      return;
    } catch (err) {
      // Fire-and-forget work of the test before (an audit entry, an invite email) may still hold
      // a row: Postgres then aborts one side of the deadlock, sometimes this one.
      const code = (err as { cause?: { code?: string } }).cause?.code;
      if (code !== '40P01' || attempt === 3) throw err;
    }
  }
}
