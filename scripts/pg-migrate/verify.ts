/**
 * Check a finished copy (scripts/pg-migrate/copy.ts). Exits 1 on any mismatch.
 *
 *   npx tsx scripts/pg-migrate/verify.ts [--only=tenants,users] [--sample=100] [--allow-rejects]
 *
 * 1. Counts: every document is transformed again, and the rows that gives for each table (child and
 *    join tables too) are compared with the table. Documents the transform rejects fail the check
 *    unless --allow-rejects says you have looked at them and accept losing them.
 * 2. Round trip: for a random sample of documents, re-run the transform and compare every
 *    produced row with the row stored in Postgres, column by column.
 * 0. Coverage: every non-empty Mongo collection has a transform (or is in NOT_COPIED).
 * 3. Foreign keys: every key in the Drizzle schema exists (an interrupted copy leaves them dropped),
 *    and for each one left NOT VALID by the copy, how many rows point nowhere.
 * Money checksums are separate: verify-money.ts.
 */

import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

import mongoose from 'mongoose';
import { eq, getTableName, sql } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { closeDb, getDb } from '../../lib/db';
import * as schema from '../../lib/db/schema';
import { uncopiedCollections } from './lib';
import { transforms } from './transforms';

const ONLY = new Set((process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? '').split(',').filter(Boolean));
const SAMPLE = Number(process.argv.find((a) => a.startsWith('--sample='))?.slice(9) ?? 100);
const ALLOW_REJECTS = process.argv.includes('--allow-rejects');

/** Normalize values so equal data compares equal across the two sides. */
function norm(v: unknown): unknown {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number') return Math.round(v * 100) / 100;
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 100) / 100; // numeric
  if (Array.isArray(v)) return v.map(norm);
  if (typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) o[k] = norm((v as any)[k]);
    return JSON.stringify(o);
  }
  return v;
}

/** The single primary-key column of a table, or null for composite keys (join tables). */
function idColumn(table: PgTable) {
  const cfg = getTableConfig(table);
  return cfg.columns.find((c) => c.primary) ?? null;
}

async function main() {
  // Bulk work: lift the database's 30s statement timeout for this process (direct endpoint only).
  process.env.PG_STATEMENT_TIMEOUT ??= '0';
  await mongoose.connect(process.env.MONGODB_URI!, { serverSelectionTimeoutMS: 10_000 });
  const db = getDb();
  const problems: string[] = [];
  /** Rows the transforms produce per table, over every document. */
  const expectedRows = new Map<PgTable, number>();
  const selected = transforms.filter((x) => ONLY.size === 0 || ONLY.has(x.collection));

  // 0. no Mongo data is left behind by a collection nothing copies
  if (ONLY.size === 0) {
    const left = await uncopiedCollections(mongoose.connection.db!, transforms.map((t) => t.collection));
    for (const c of left) {
      console.log(`✗ ${c.name}: ${c.count} documents, no transform copies this collection`);
      problems.push(`${c.name}: ${c.count} documents not copied (add a transform or NOT_COPIED in lib.ts)`);
    }
    if (!left.length) console.log('✓ every non-empty collection has a transform');
  }

  for (const t of selected) {
    await t.prepare?.(mongoose.connection.db!);
    const coll = mongoose.connection.db!.collection(t.collection);
    for (const table of t.tables) expectedRows.set(table, expectedRows.get(table) ?? 0);

    // 1. counts (compared per table after the loop)
    const mongoCount = await coll.countDocuments();
    let transformRejects = 0;
    let skipped = 0;
    for await (const doc of coll.find({}, { projection: {} })) {
      if (t.skip?.(doc)) { skipped++; continue; } // copy.ts doesn't copy these either
      try {
        for (const [table] of t.map(doc)) expectedRows.set(table, (expectedRows.get(table) ?? 0) + 1);
      } catch { transformRejects++; } // copy.ts logs these to the rejects folder
    }
    console.log(`${transformRejects ? '✗' : '✓'} ${t.collection}: mongo ${mongoCount}${transformRejects ? ` (−${transformRejects} rejected)` : ''}${skipped ? ` (−${skipped} skipped)` : ''}`);
    if (transformRejects && !ALLOW_REJECTS) problems.push(`${t.collection}: ${transformRejects} documents rejected (see the rejects folder; --allow-rejects to accept)`);

    // 2. round-trip sample
    const sample = await coll.aggregate([{ $sample: { size: SAMPLE } }]).toArray();
    let diffs = 0;
    for (const doc of sample) {
      if (t.skip?.(doc)) continue;
      let out;
      try { out = t.map(doc); } catch { continue; }
      for (const [table, row] of out) {
        const pk = idColumn(table);
        if (!pk || row.id == null) continue; // join tables: covered by the per-table counts
        const [stored] = await db.select().from(table).where(eq(pk, row.id as string));
        if (!stored) {
          diffs++;
          if (diffs <= 5) console.log(`    missing ${getTableName(table)} ${row.id}`);
          continue;
        }
        for (const [key, value] of Object.entries(row)) {
          const a = norm(value);
          const b = norm((stored as any)[key]);
          if (JSON.stringify(a) !== JSON.stringify(b)) {
            diffs++;
            if (diffs <= 5) console.log(`    ${getTableName(table)} ${row.id}.${key}: mongo ${JSON.stringify(a)} ≠ pg ${JSON.stringify(b)}`);
          }
        }
      }
    }
    if (diffs) problems.push(`${t.collection}: ${diffs} field differences in a sample of ${sample.length}`);
    else console.log(`  sample of ${sample.length}: identical`);
  }

  // 1b. rows per table. With --only, a table other collections also fill can't be compared.
  const unselected = new Set(transforms.filter((t) => !selected.includes(t)).flatMap((t) => t.tables));
  for (const [table, expected] of expectedRows) {
    if (unselected.has(table)) continue;
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(table);
    if (n === expected) continue;
    console.log(`✗ ${getTableName(table)}: expected ${expected} rows, found ${n}`);
    problems.push(`${getTableName(table)}: expected ${expected} rows, found ${n}`);
  }

  // 3. every foreign key of the schema is there (Postgres cuts names at 63 characters)
  const live = new Set(
    [...(await db.execute<{ key: string }>(sql`SELECT conrelid::regclass::text || '.' || conname AS key FROM pg_constraint WHERE contype = 'f'`))].map((r) => r.key)
  );
  const declared = (Object.values(schema) as unknown[])
    .filter((t): t is PgTable => t instanceof PgTable)
    .flatMap((t) => getTableConfig(t).foreignKeys.map((fk) => `${getTableName(t)}.${fk.getName().slice(0, 63)}`));
  const missing = declared.filter((key) => !live.has(key));
  console.log(`${missing.length ? '✗' : '✓'} foreign keys: ${declared.length - missing.length} of ${declared.length} present`);
  if (missing.length) problems.push(`${missing.length} foreign keys are missing, e.g. ${missing.slice(0, 3).join(', ')}: run the copy again`);

  // NOT VALID foreign keys -> orphan counts
  const invalid = await db.execute<{ table: string; name: string; def: string }>(sql`
    SELECT conrelid::regclass::text AS table, conname AS name, pg_get_constraintdef(oid) AS def
    FROM pg_constraint WHERE contype = 'f' AND NOT convalidated`);
  for (const fk of invalid) {
    const m = /^FOREIGN KEY \(([^)]+)\) REFERENCES ([^(]+)\(([^)]+)\)/.exec(fk.def);
    if (!m) continue;
    const [, col, refTable, refCol] = m;
    const [{ n }] = await db.execute<{ n: number }>(sql.raw(
      `SELECT count(*)::int AS n FROM ${fk.table} c WHERE c.${col} IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM ${refTable} p WHERE p.${refCol} = c.${col})`
    ));
    console.log(`✗ orphans: ${fk.table}.${col} → ${refTable}: ${n} rows`);
    problems.push(`${fk.table}.${col}: ${n} orphaned references`);
  }

  console.log(problems.length ? `\n✗ ${problems.length} problem(s)` : '\n✓ verified');
  await mongoose.disconnect();
  await closeDb();
  process.exit(problems.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
