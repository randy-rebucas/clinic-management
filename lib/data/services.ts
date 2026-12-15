import 'server-only';

import { and, asc, eq, getTableColumns, ilike, inArray, or, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { likeText } from '@/lib/db/search';
import { services } from '@/lib/db/schema';

/**
 * The clinic's price list (Postgres). Replaces models/Service. API shape: Mongoose's lean
 * service, `_id` for `id`, null columns left out.
 */

export type ServiceRow = typeof services.$inferSelect;
export type ServiceDoc = Record<string, any> & { _id: string; code: string; name: string; unitPrice: number; active: boolean };

/** Another service at this clinic has the code (services_tenant_code_uq). */
export class ServiceCodeTakenError extends Error {
  constructor() {
    super('Another service already has this code');
    this.name = 'ServiceCodeTakenError';
  }
}

const lower = (id: string) => id.toLowerCase();
const hex = (id: unknown) => (typeof id === 'string' && isHexId(lower(id)) ? lower(id) : null);
const KNOWN = new Set(Object.keys(getTableColumns(services)));
const TRIMMED = new Set(['code', 'name', 'description', 'type', 'unit']);

export function serviceDoc(row: Partial<ServiceRow>): ServiceDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    doc[key === 'id' ? '_id' : key] = value;
  }
  return doc as ServiceDoc;
}

/** The price list: on it (default), off it (`active: 'false'`) or both (`'all'`), by category and name. */
export async function listServices(
  tenantId: string,
  f: { active?: string | null; category?: string | null; categories?: ServiceRow['category'][]; search?: string | null; limit?: number } = {},
  db: DbOrTx = getDb()
): Promise<ServiceDoc[]> {
  const where: (SQL | undefined)[] = [eq(services.tenantId, tenantId)];
  if (f.active === 'false') where.push(eq(services.active, false));
  else if (f.active !== 'all') where.push(eq(services.active, true));
  if (f.category) where.push(eq(services.category, f.category as ServiceRow['category']));
  if (f.categories) where.push(inArray(services.category, f.categories));
  if (f.search) {
    const p = likeText(f.search);
    where.push(or(ilike(services.name, p), ilike(services.code, p), ilike(services.description, p)));
  }
  const rows = await db
    .select()
    .from(services)
    .where(and(...where))
    .orderBy(asc(services.category), asc(services.name), asc(services.id))
    .limit(f.limit ?? 200);
  return rows.map(serviceDoc);
}

export async function getServiceRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<ServiceRow | null> {
  const sid = hex(id);
  if (!sid) return null;
  const [row] = await db.select().from(services).where(and(eq(services.tenantId, tenantId), eq(services.id, sid)));
  return row ?? null;
}

/** Codes in use at the clinic that start with `prefix` (case ignored), on or off the list. */
export async function codesWithPrefix(tenantId: string, prefix: string, db: DbOrTx = getDb()): Promise<string[]> {
  const rows = await db
    .select({ code: services.code })
    .from(services)
    .where(and(eq(services.tenantId, tenantId), ilike(services.code, `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)));
  return rows.map((r) => r.code);
}

function columns(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined || !KNOWN.has(k) || k === 'id' || k === 'tenantId') continue;
    out[k] = TRIMMED.has(k) && typeof v === 'string' ? v.trim() : k === 'duration' && typeof v === 'number' ? Math.round(v) : v;
  }
  return out;
}

const uniqueOr = (error: unknown) => {
  if (pgError(error)?.code === UNIQUE_VIOLATION) return new ServiceCodeTakenError();
  return error;
};

export async function createService(tenantId: string, values: Record<string, unknown>, db: DbOrTx = getDb()): Promise<ServiceDoc> {
  try {
    const [row] = await db
      .insert(services)
      .values({ ...(columns(values) as typeof services.$inferInsert), id: newId(), tenantId })
      .returning();
    return serviceDoc(row);
  } catch (error) {
    throw uniqueOr(error);
  }
}

/** Set `set` and clear `clear`; returns the row before and after. */
export async function updateService(
  tenantId: string,
  id: string,
  set: Record<string, unknown>,
  clear: string[],
  db: DbOrTx = getDb()
): Promise<{ before: ServiceRow; after: ServiceRow } | null> {
  const sid = hex(id);
  if (!sid) return null;
  try {
    return await db.transaction(async (tx) => {
      const [before] = await tx.select().from(services).where(and(eq(services.tenantId, tenantId), eq(services.id, sid))).for('update');
      if (!before) return null;
      const values: Record<string, unknown> = { ...columns(set), updatedAt: new Date() };
      for (const k of clear) if (KNOWN.has(k)) values[k] = null;
      const [after] = await tx.update(services).set(values).where(eq(services.id, sid)).returning();
      return { before, after };
    });
  } catch (error) {
    throw uniqueOr(error);
  }
}

/** Take a service off the price list. 'already' when it is off it. */
export async function retireService(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<ServiceRow | 'not-found' | 'already'> {
  const sid = hex(id);
  if (!sid) return 'not-found';
  const [row] = await db
    .update(services)
    .set({ active: false, updatedAt: new Date() })
    .where(and(eq(services.tenantId, tenantId), eq(services.id, sid), eq(services.active, true)))
    .returning();
  if (row) return row;
  const [exists] = await db.select({ id: services.id }).from(services).where(and(eq(services.tenantId, tenantId), eq(services.id, sid)));
  return exists ? 'already' : 'not-found';
}
