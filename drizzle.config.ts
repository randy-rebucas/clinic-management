import { config } from 'dotenv';
import { defineConfig } from 'drizzle-kit';

// Same env files as the app: .env.local for local Docker Postgres. For Neon, run with
// DATABASE_URL set to the *direct* (non-pooler) connection string: migrations need a session.
config({ path: '.env.local' });

export default defineConfig({
  dialect: 'postgresql',
  schema: './lib/db/schema/index.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
  strict: true,
  verbose: true,
});
