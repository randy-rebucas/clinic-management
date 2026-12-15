import 'server-only';

import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { hmos, invoices, philhealthCaseRates } from '@/lib/db/schema';

/**
 * Third-party payers (Postgres): the clinic's HMO / insurer / company directory (models/Hmo) and
 * its PhilHealth case rates (models/PhilhealthCaseRate). API shape: `_id` plus the columns, a
 * null column left out; tenantId and timestamps only where Mongo's `select` kept them.
 */

export type HmoRow = typeof hmos.$inferSelect;
export type CaseRateRow = typeof philhealthCaseRates.$inferSelect;
export type HmoValues = Partial<Omit<typeof hmos.$inferInsert, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>>;
export type CaseRateValues = Partial<Omit<typeof philhealthCaseRates.$inferInsert, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>>;

const lower = (id: string) => String(id).toLowerCase();

function compact(values: Record<string, unknown>): Record<string, any> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

/** The directory fields (Mongo HMO_FIELDS) with `_id`. */
export function hmoDoc(r: HmoRow): Record<string, any> {
  const { id, tenantId: _t, createdAt: _c, updatedAt: _u, ...rest } = r;
  return compact({ _id: id, ...rest });
}

export function caseRateDoc(r: CaseRateRow, full = false): Record<string, any> {
  const { id, tenantId, createdAt, updatedAt, ...rest } = r;
  return compact({ _id: id, ...rest, ...(full ? { tenantId, createdAt, updatedAt } : {}) });
}

// ── HMOs ─────────────────────────────────────────────────────────────────────────────────

/** The clinic's payers by name (case-insensitive), optionally only active ones. */
export async function listHmos(tenantId: string, opts: { activeOnly?: boolean; limit?: number } = {}, db: DbOrTx = getDb()) {
  const rows = await db
    .select()
    .from(hmos)
    .where(and(eq(hmos.tenantId, tenantId), opts.activeOnly ? eq(hmos.active, true) : undefined))
    .orderBy(asc(sql`lower(${hmos.name})`), asc(hmos.id))
    .limit(opts.limit ?? 500);
  return rows.map(hmoDoc);
}

export async function getHmoRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<HmoRow | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db.select().from(hmos).where(and(eq(hmos.tenantId, tenantId), eq(hmos.id, lower(id))));
  return row ?? null;
}

export async function hmoRowsByIds(tenantId: string, ids: string[], db: DbOrTx = getDb()): Promise<Map<string, HmoRow>> {
  const valid = [...new Set(ids.map(lower).filter(isHexId))];
  if (!valid.length) return new Map();
  const rows = await db.select().from(hmos).where(and(eq(hmos.tenantId, tenantId), inArray(hmos.id, valid)));
  return new Map(rows.map((r) => [r.id, r]));
}

/** Add a payer; a duplicate name (any case) throws 23505 on hmos_tenant_name_uq. */
export async function createHmo(tenantId: string, values: HmoValues & { name: string }, db: DbOrTx = getDb()): Promise<HmoRow> {
  const [row] = await db.insert(hmos).values({ ...values, id: newId(), tenantId }).returning();
  return row;
}

/**
 * Change a payer. A rename renames its claims not yet paid in the same transaction, so reports
 * keep grouping them together. Null when it isn't this clinic's.
 */
export async function updateHmo(tenantId: string, id: string, values: HmoValues, db: DbOrTx = getDb()): Promise<HmoRow | null> {
  if (!isHexId(lower(id))) return null;
  return db.transaction(async (tx) => {
    const [before] = await tx
      .select({ name: hmos.name })
      .from(hmos)
      .where(and(eq(hmos.tenantId, tenantId), eq(hmos.id, lower(id))))
      .for('update');
    if (!before) return null;
    const [row] = Object.keys(values).length
      ? await tx.update(hmos).set(values).where(eq(hmos.id, lower(id))).returning()
      : await tx.select().from(hmos).where(eq(hmos.id, lower(id)));
    if (row.name !== before.name) {
      await tx
        .update(invoices)
        .set({ insuranceProvider: row.name, updatedAt: new Date() })
        .where(and(eq(invoices.tenantId, tenantId), eq(invoices.insuranceHmoId, row.id), inArray(invoices.insuranceStatus, ['pending', 'approved'])));
    }
    return row;
  });
}

// ── PhilHealth case rates ────────────────────────────────────────────────────────────────

export async function listCaseRates(tenantId: string, opts: { activeOnly?: boolean } = {}, db: DbOrTx = getDb()) {
  const rows = await db
    .select()
    .from(philhealthCaseRates)
    .where(and(eq(philhealthCaseRates.tenantId, tenantId), opts.activeOnly ? eq(philhealthCaseRates.active, true) : undefined))
    .orderBy(asc(philhealthCaseRates.code))
    .limit(2000);
  return rows.map((r) => caseRateDoc(r));
}

export async function getCaseRateRow(tenantId: string, id: string, opts: { activeOnly?: boolean } = {}, db: DbOrTx = getDb()): Promise<CaseRateRow | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .select()
    .from(philhealthCaseRates)
    .where(
      and(
        eq(philhealthCaseRates.tenantId, tenantId),
        eq(philhealthCaseRates.id, lower(id)),
        opts.activeOnly ? eq(philhealthCaseRates.active, true) : undefined
      )
    );
  return row ?? null;
}

/** Add a case rate; a duplicate code throws 23505 on philhealth_case_rates_tenant_code_uq. */
export async function createCaseRate(tenantId: string, values: CaseRateValues & { code: string; description: string; amount: number }, db: DbOrTx = getDb()) {
  const [row] = await db.insert(philhealthCaseRates).values({ ...values, id: newId(), tenantId }).returning();
  return row;
}

export async function updateCaseRate(tenantId: string, id: string, values: CaseRateValues, db: DbOrTx = getDb()): Promise<CaseRateRow | null> {
  if (!isHexId(lower(id))) return null;
  const where = and(eq(philhealthCaseRates.tenantId, tenantId), eq(philhealthCaseRates.id, lower(id)));
  const [row] = Object.keys(values).length
    ? await db.update(philhealthCaseRates).set(values).where(where).returning()
    : await db.select().from(philhealthCaseRates).where(where);
  return row ?? null;
}
