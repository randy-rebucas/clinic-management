/**
 * Money checksums for a finished copy (scripts/pg-migrate/copy.ts). Exits 1 on any mismatch.
 *
 *   npx tsx scripts/pg-migrate/verify-money.ts
 *
 * Per tenant, Mongo `invoices` vs Postgres `invoices` + children:
 *   invoice count, sum of invoices.total, sum of payments.amount, sum of items.total.
 * Sums may differ by at most 0.005 per tenant per sum (numeric(12,2) vs JS doubles).
 * Mongo documents the copy rejected are not excluded: a reject shows up here as a mismatch.
 */

import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

import mongoose from 'mongoose';
import { sql } from 'drizzle-orm';
import { closeDb, getDb } from '../../lib/db';

const TOLERANCE = 0.005;

type Sums = { invoices: number; total: number; payments: number; items: number };
const zero = (): Sums => ({ invoices: 0, total: 0, payments: 0, items: 0 });

/** Number-like (number, numeric string, Decimal128) -> number; anything else -> 0, as $sum does. */
const toNum = (v: unknown): number => {
  if (v == null || v === '') return 0;
  const n = typeof v === 'number' ? v : Number((v as any)?.toString?.() ?? v);
  return Number.isFinite(n) ? n : 0;
};

async function mongoSums(): Promise<Map<string, Sums>> {
  const out = new Map<string, Sums>();
  const cursor = mongoose.connection.db!
    .collection('invoices')
    .find({}, { projection: { tenantId: 1, total: 1, 'payments.amount': 1, 'items.total': 1 } });
  for await (const d of cursor) {
    const key = d.tenantId ? String(d.tenantId) : '(none)';
    const s = out.get(key) ?? zero();
    s.invoices += 1;
    s.total += toNum(d.total);
    for (const p of Array.isArray(d.payments) ? d.payments : []) s.payments += toNum(p?.amount);
    for (const it of Array.isArray(d.items) ? d.items : []) s.items += toNum(it?.total);
    out.set(key, s);
  }
  return out;
}

async function pgSums(): Promise<Map<string, Sums>> {
  const rows = await getDb().execute<{ tenant: string | null; invoices: number; total: string | null; payments: string | null; items: string | null }>(sql`
    SELECT i.tenant_id AS tenant,
           count(*)::int AS invoices,
           sum(i.total) AS total,
           sum((SELECT sum(p.amount) FROM invoice_payments p WHERE p.invoice_id = i.id)) AS payments,
           sum((SELECT sum(it.total) FROM invoice_items it WHERE it.invoice_id = i.id)) AS items
    FROM invoices i
    GROUP BY i.tenant_id`);
  const out = new Map<string, Sums>();
  for (const r of rows) {
    out.set(r.tenant ? r.tenant.trim() : '(none)', {
      invoices: r.invoices,
      total: toNum(r.total),
      payments: toNum(r.payments),
      items: toNum(r.items),
    });
  }
  return out;
}

async function main() {
  // Bulk work: lift the database's 30s statement timeout for this process (direct endpoint only).
  process.env.PG_STATEMENT_TIMEOUT ??= '0';
  if (!process.env.MONGODB_URI || !process.env.DATABASE_URL) throw new Error('MONGODB_URI and DATABASE_URL must both be set.');
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10_000 });

  const mongo = await mongoSums();
  const pg = await pgSums();
  const problems: string[] = [];
  const all = zero();
  const allPg = zero();

  for (const tenant of [...new Set([...mongo.keys(), ...pg.keys()])].sort()) {
    const m = mongo.get(tenant) ?? zero();
    const p = pg.get(tenant) ?? zero();
    const bad: string[] = [];
    if (m.invoices !== p.invoices) bad.push(`count ${m.invoices} ≠ ${p.invoices}`);
    for (const k of ['total', 'payments', 'items'] as const) {
      if (Math.abs(m[k] - p[k]) > TOLERANCE) bad.push(`${k} ${m[k].toFixed(2)} ≠ ${p[k].toFixed(2)}`);
    }
    for (const k of Object.keys(all) as (keyof Sums)[]) { all[k] += m[k]; allPg[k] += p[k]; }
    const line = `${tenant}: ${m.invoices} invoices, total ${m.total.toFixed(2)}, payments ${m.payments.toFixed(2)}, items ${m.items.toFixed(2)}`;
    if (bad.length) {
      console.log(`✗ ${line}\n    mongo ≠ pg: ${bad.join('; ')}`);
      problems.push(`${tenant}: ${bad.join('; ')}`);
    } else {
      console.log(`✓ ${line}`);
    }
  }

  console.log(
    `\nAll tenants — mongo: ${all.invoices} invoices, total ${all.total.toFixed(2)}, payments ${all.payments.toFixed(2)}, items ${all.items.toFixed(2)}` +
      `\n               pg: ${allPg.invoices} invoices, total ${allPg.total.toFixed(2)}, payments ${allPg.payments.toFixed(2)}, items ${allPg.items.toFixed(2)}`
  );
  console.log(problems.length ? `\n✗ ${problems.length} tenant(s) with money mismatches` : '\n✓ money checksums match');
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
