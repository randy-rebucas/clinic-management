import { sql } from 'drizzle-orm';
import { getDb } from '@/lib/db';

/** Empty every table (between tests). Cheap enough for 126 small tables. */
export async function resetDb() {
  await getDb().execute(sql`
    DO $$ DECLARE r record; BEGIN
      EXECUTE (SELECT 'TRUNCATE ' || string_agg(format('%I', tablename), ', ') || ' CASCADE'
               FROM pg_tables WHERE schemaname = 'public');
    END $$`);
}
