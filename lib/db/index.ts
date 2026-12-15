import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

/**
 * PostgreSQL connection (replaces lib/mongodb.ts during the MongoDB -> Postgres migration).
 *
 * One client per process, cached on globalThis so Next.js dev reloads and warm serverless
 * invocations reuse it. In production DATABASE_URL is Neon's pooled (-pooler) endpoint, which
 * runs PgBouncer in transaction mode, so prepared statements are turned off.
 */

export type Database = PostgresJsDatabase<typeof schema>;

declare global {
  var __clinicPg: { client: ReturnType<typeof postgres>; db: Database } | undefined;
}

function create() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not set. Add it to .env.local (see .env.example).');
  }
  const client = postgres(url, {
    // Small pool per instance, same reasoning as the Mongo maxPoolSize of 10.
    max: Number(process.env.PG_POOL_MAX ?? 10),
    idle_timeout: 60,
    connect_timeout: 10,
    prepare: false,
    // The app relies on the database defaults (drizzle/0003: statement 30s, idle in transaction
    // 60s, lock 10s). Long scripts on the *direct* endpoint set PG_STATEMENT_TIMEOUT=0 to lift
    // them; the pooled endpoint does not accept startup parameters, so the app never sends one.
    ...(process.env.PG_STATEMENT_TIMEOUT !== undefined
      ? {
          connection: {
            statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT),
            lock_timeout: Number(process.env.PG_STATEMENT_TIMEOUT),
            idle_in_transaction_session_timeout: Number(process.env.PG_STATEMENT_TIMEOUT),
          },
        }
      : {}),
  });
  return { client, db: drizzle(client, { schema, casing: 'snake_case' }) };
}

/** The Drizzle database. Created on first use, so importing this module never connects. */
export function getDb(): Database {
  if (!globalThis.__clinicPg) globalThis.__clinicPg = create();
  return globalThis.__clinicPg.db;
}

/** Close the pool. For scripts and tests; route handlers never call this. */
export async function closeDb(): Promise<void> {
  const conn = globalThis.__clinicPg;
  globalThis.__clinicPg = undefined;
  if (conn) await conn.client.end({ timeout: 5 });
}

/** Transaction handle type, for data-layer functions that accept either db or tx. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
export type DbOrTx = Database | Tx;
