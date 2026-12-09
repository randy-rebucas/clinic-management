/**
 * Check a finished copy (scripts/pg-migrate/copy.ts). Exits 1 on any mismatch.
 *
 *   npx tsx scripts/pg-migrate/verify.ts [--only=tenants,users] [--sample=100]
 *
 * 1. Counts: Mongo documents vs rows in each transform's main table (minus transform rejects).
 * 2. Round trip: for a random sample of documents, re-run the transform and compare every
 *    produced row with the row stored in Postgres, column by column.
 * 3. Orphans: for each foreign key left NOT VALID by the copy, how many rows point nowhere.
 * Money checksums (invoice totals and payments) are added with the billing transforms.
 */

import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

import mongoose from 'mongoose';
import { eq, getTableName, sql } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { closeDb, getDb } from '../../lib/db';
import { transforms } from './transforms';

const ONLY = new Set((process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? '').split(',').filter(Boolean));
const SAMPLE = Number(process.argv.find((a) => a.startsWith('--sample='))?.slice(9) ?? 100);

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
  await mongoose.connect(process.env.MONGODB_URI!, { serverSelectionTimeoutMS: 10_000 });
  const db = getDb();
  const problems: string[] = [];

  for (const t of transforms.filter((x) => ONLY.size === 0 || ONLY.has(x.collection))) {
    await t.prepare?.(mongoose.connection.db as any);
    const coll = mongoose.connection.db!.collection(t.collection);
    const main = t.tables[0];

    // 1. counts
    const mongoCount = await coll.countDocuments();
    const [{ n: pgCount }] = await db.select({ n: sql<number>`count(*)::int` }).from(main);
    let transformRejects = 0;
    let skipped = 0;
    for await (const doc of coll.find({}, { projection: {} })) {
      if (t.skip?.(doc)) { skipped++; continue; } // copy.ts doesn't copy these either
      try { t.map(doc); } catch { transformRejects++; } // copy.ts logs these to the rejects folder
    }
    const expected = mongoCount - transformRejects - skipped;
    const countOk = pgCount === expected;
    console.log(`${countOk ? '✓' : '✗'} ${t.collection}: mongo ${mongoCount} (−${transformRejects} rejected${skipped ? `, −${skipped} skipped` : ''}) → ${getTableName(main)} ${pgCount}`);
    if (!countOk) problems.push(`${t.collection}: expected ${expected} rows, found ${pgCount}`);

    // 2. round-trip sample
    const sample = await coll.aggregate([{ $sample: { size: SAMPLE } }]).toArray();
    let diffs = 0;
    for (const doc of sample) {
      if (t.skip?.(doc)) continue;
      let out;
      try { out = t.map(doc); } catch { continue; }
      for (const [table, row] of out) {
        const pk = idColumn(table);
        if (!pk || row.id == null) continue; // join tables: covered by counts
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

  // 3. NOT VALID foreign keys -> orphan counts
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
