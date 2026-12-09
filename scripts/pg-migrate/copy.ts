/**
 * Copy MongoDB -> PostgreSQL (Phase 2 of the migration plan).
 *
 *   npx tsx scripts/pg-migrate/copy.ts                  # full copy: truncate every target table, then load
 *   npx tsx scripts/pg-migrate/copy.ts --only=tenants   # just these collections (comma-separated)
 *   npx tsx scripts/pg-migrate/copy.ts --dry            # transform everything, write nothing
 *
 * Source: MONGODB_URI, target: DATABASE_URL (both from .env.local; `pnpm prod` overrides them).
 * The Postgres schema must already be migrated (pnpm db:migrate).
 *
 * How it loads:
 * 1. Foreign keys on the target tables are dropped (definitions kept), so collections can load
 *    in any order and cross-references (users <-> doctors) don't matter.
 * 2. Each collection is streamed with a cursor, transformed, and inserted in batches. A batch that
 *    fails is retried row by row; rows Postgres refuses (bad enum, NOT NULL, check) go to
 *    backups/pg-migrate-rejects/<table>.jsonl with the error. Documents a transform rejects go
 *    to <collection>.jsonl.
 * 3. Foreign keys are re-added. One that fails because of orphaned references is re-added
 *    NOT VALID (new writes are still checked) and its orphan count is reported, for a decision.
 */

import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

import mongoose from 'mongoose';
import { getTableName, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { closeDb, getDb } from '../../lib/db';
import { RejectDoc, type Transform } from './lib';
import { transforms } from './transforms';

const DRY = process.argv.includes('--dry');
const ONLY = new Set(
  (process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? '').split(',').filter(Boolean)
);
const BATCH = 500;
const REJECT_DIR = path.resolve(process.cwd(), process.env.PG_MIGRATE_REJECT_DIR ?? 'backups/pg-migrate-rejects');

type Fk = { table: string; name: string; def: string };

function reject(file: string, record: unknown) {
  fs.mkdirSync(REJECT_DIR, { recursive: true });
  fs.appendFileSync(path.join(REJECT_DIR, `${file}.jsonl`), JSON.stringify(record) + '\n');
}

async function foreignKeys(tables: string[]): Promise<Fk[]> {
  // drizzle passes a JS array as separate params, so build an IN list.
  const list = sql.join(tables.map((t) => sql`${t}`), sql`, `);
  const rows = await getDb().execute<{ table: string; name: string; def: string }>(sql`
    SELECT c.conrelid::regclass::text AS table, c.conname AS name, pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND (c.conrelid::regclass::text IN (${list}) OR c.confrelid::regclass::text IN (${list}))`);
  return [...rows];
}

async function insertRows(table: PgTable, rows: Record<string, unknown>[], counts: Map<string, number>) {
  const name = getTableName(table);
  const db = getDb();
  try {
    await db.insert(table).values(rows as any);
    counts.set(name, (counts.get(name) ?? 0) + rows.length);
  } catch {
    for (const row of rows) {
      try {
        await db.insert(table).values(row as any);
        counts.set(name, (counts.get(name) ?? 0) + 1);
      } catch (err: any) {
        reject(name, { error: err?.cause?.message ?? err?.message, row });
        counts.set(`${name} (rejected)`, (counts.get(`${name} (rejected)`) ?? 0) + 1);
      }
    }
  }
}

async function copyCollection(t: Transform, counts: Map<string, number>) {
  const cursor = mongoose.connection.db!.collection(t.collection).find({}, { batchSize: 1000 });
  const pending = new Map<PgTable, Record<string, unknown>[]>();
  let docs = 0;
  let skipped = 0;

  const flush = async (table: PgTable) => {
    const rows = pending.get(table);
    if (!rows?.length) return;
    pending.set(table, []);
    if (!DRY) await insertRows(table, rows, counts);
    else counts.set(getTableName(table), (counts.get(getTableName(table)) ?? 0) + rows.length);
  };

  for await (const doc of cursor) {
    docs++;
    if (t.skip?.(doc)) {
      skipped++;
      continue;
    }
    let out;
    try {
      out = t.map(doc);
    } catch (err: any) {
      reject(t.collection, { error: err?.message, _id: String(doc._id), rejectedByTransform: err instanceof RejectDoc });
      continue;
    }
    // Parent rows first: children of this batch reference them (only matters once FKs return).
    for (const [table, row] of out) {
      const list = pending.get(table) ?? [];
      list.push(row);
      pending.set(table, list);
      if (list.length >= BATCH) await flush(table);
    }
  }
  for (const table of t.tables) await flush(table);
  console.log(`  ${t.collection}: ${docs} documents${skipped ? ` (${skipped} skipped by transform)` : ''}`);
  if (skipped) counts.set(`${t.collection} (skipped docs)`, skipped);
}

async function main() {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri || !process.env.DATABASE_URL) throw new Error('MONGODB_URI and DATABASE_URL must both be set.');

  const selected = transforms.filter((t) => ONLY.size === 0 || ONLY.has(t.collection));
  if (!selected.length) throw new Error(`No transforms match --only=${[...ONLY].join(',')}`);
  const tableNames = [...new Set(selected.flatMap((t) => t.tables.map(getTableName)))];

  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10_000 });
  const db = getDb();
  fs.rmSync(REJECT_DIR, { recursive: true, force: true });
  console.log(`${DRY ? '[dry run] ' : ''}Copying ${selected.length} collections into ${tableNames.length} tables`);

  let fks: Fk[] = [];
  if (!DRY) {
    // FKs pointing *into* the selected tables matter too (TRUNCATE ... CASCADE would empty them).
    fks = await foreignKeys(tableNames);
    for (const fk of fks) await db.execute(sql.raw(`ALTER TABLE ${fk.table} DROP CONSTRAINT "${fk.name}"`));
    await db.execute(sql.raw(`TRUNCATE ${tableNames.map((n) => `"${n}"`).join(', ')}`));
  }

  const counts = new Map<string, number>();
  const started = Date.now();
  for (const t of selected) await t.prepare?.(mongoose.connection.db as any);
  for (const t of selected) await copyCollection(t, counts);

  const orphanFks: string[] = [];
  for (const fk of fks) {
    // A key left NOT VALID by an earlier --only run must get a fresh chance to validate.
    fk.def = fk.def.replace(/\s+NOT VALID$/, '');
    try {
      await db.execute(sql.raw(`ALTER TABLE ${fk.table} ADD CONSTRAINT "${fk.name}" ${fk.def}`));
    } catch {
      await db.execute(sql.raw(`ALTER TABLE ${fk.table} ADD CONSTRAINT "${fk.name}" ${fk.def} NOT VALID`));
      orphanFks.push(`${fk.table}.${fk.name}`);
    }
  }

  console.log(`\nRows written (${((Date.now() - started) / 1000).toFixed(1)}s):`);
  for (const [name, n] of [...counts].sort()) console.log(`  ${name.padEnd(48)} ${n}`);
  if (orphanFks.length) {
    console.log(`\n⚠️  ${orphanFks.length} foreign keys have orphaned references (re-added NOT VALID):`);
    for (const f of orphanFks) console.log(`  ${f}`);
    console.log('   Run scripts/pg-migrate/verify.ts for counts per key.');
  }
  if (fs.existsSync(REJECT_DIR)) console.log(`\nRejects: ${REJECT_DIR}`);

  await mongoose.disconnect();
  await closeDb();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
