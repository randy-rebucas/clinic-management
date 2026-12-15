import 'server-only';

import { and, asc, eq, getTableColumns, ilike, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { likeText } from '@/lib/db/search';
import { medicines, visits, visitTreatmentMedications } from '@/lib/db/schema';

/**
 * The clinic's medicines list (Postgres). Replaces models/Medicine. API shape: Mongoose's lean
 * medicine, `_id` for `id`, null columns left out, `tenantId` included as Mongoose gave it.
 */

export type MedicineRow = typeof medicines.$inferSelect;
export type MedicineDoc = Record<string, any> & { _id: string; name: string; strength: string; active: boolean };

const lower = (id: string) => id.toLowerCase();
const hex = (id: unknown) => (typeof id === 'string' && isHexId(lower(id)) ? lower(id) : null);

export function medicineDoc(row: Partial<MedicineRow>): MedicineDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    doc[key === 'id' ? '_id' : key] = value;
  }
  return doc as MedicineDoc;
}

/** Name, generic name or a brand name contains `search` (case ignored). */
function searchWhere(search: string): SQL {
  const p = likeText(search);
  return or(
    ilike(medicines.name, p),
    ilike(medicines.genericName, p),
    sql`exists (select 1 from unnest(${medicines.brandNames}) b where b ilike ${p})`
  )!;
}

/**
 * The list for the pickers and searches: on the list (default), off it (`active: 'false'`) or
 * both (`'all'`), optionally of one category and form, at most `limit`, by name.
 */
export async function listMedicines(
  tenantId: string,
  f: { active?: string | null; category?: string | null; form?: string | null; search?: string | null; limit?: number } = {},
  db: DbOrTx = getDb()
): Promise<MedicineDoc[]> {
  const where: (SQL | undefined)[] = [eq(medicines.tenantId, tenantId)];
  if (f.active === 'false') where.push(eq(medicines.active, false));
  else if (f.active !== 'all') where.push(eq(medicines.active, true));
  if (f.category) where.push(eq(medicines.category, f.category));
  if (f.form) where.push(eq(medicines.form, f.form as MedicineRow['form']));
  if (f.search) where.push(searchWhere(f.search));
  const rows = await db
    .select()
    .from(medicines)
    .where(and(...where))
    .orderBy(asc(medicines.name), asc(medicines.id))
    .limit(f.limit ?? 100);
  return rows.map(medicineDoc);
}

/** Every medicine of the clinic, by name, without the tenant (the medicines page). */
export async function allMedicines(tenantId: string, limit: number, db: DbOrTx = getDb()): Promise<MedicineRow[]> {
  return db.select().from(medicines).where(eq(medicines.tenantId, tenantId)).orderBy(asc(medicines.name), asc(medicines.id)).limit(limit);
}

export async function getMedicine(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<MedicineDoc | null> {
  const mid = hex(id);
  if (!mid) return null;
  const [row] = await db.select().from(medicines).where(and(eq(medicines.tenantId, tenantId), eq(medicines.id, mid)));
  return row ? medicineDoc(row) : null;
}

/** The clinic's medicine with exactly this name (case ignored), optionally not `exceptId`. */
export async function medicineNamed(
  tenantId: string,
  name: string,
  opts: { exceptId?: string; activeOnly?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<MedicineRow | null> {
  const where: (SQL | undefined)[] = [eq(medicines.tenantId, tenantId), sql`lower(${medicines.name}) = lower(${name})`];
  if (opts.exceptId) where.push(ne(medicines.id, lower(opts.exceptId)));
  if (opts.activeOnly) where.push(eq(medicines.active, true));
  const [row] = await db
    .select()
    .from(medicines)
    .where(and(...where))
    .orderBy(asc(medicines.id))
    .limit(1);
  return row ?? null;
}

/** These medicines of this clinic, name by id. */
export async function medicineNamesById(tenantId: string, ids: string[], db: DbOrTx = getDb()): Promise<Map<string, string>> {
  const valid = [...new Set(ids.map(hex).filter((v): v is string => Boolean(v)))];
  if (!valid.length) return new Map();
  const rows = await db.select({ id: medicines.id, name: medicines.name }).from(medicines).where(and(eq(medicines.tenantId, tenantId), inArray(medicines.id, valid)));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Active medicines matching `search` (or any), for the visit form's medicine suggestions. */
export async function medicineSuggestions(tenantId: string, search: string, limit: number, db: DbOrTx = getDb()) {
  return db
    .select({
      name: medicines.name,
      genericName: medicines.genericName,
      standardDosage: medicines.standardDosage,
      standardFrequency: medicines.standardFrequency,
      duration: medicines.duration,
    })
    .from(medicines)
    .where(and(eq(medicines.tenantId, tenantId), eq(medicines.active, true), search ? searchWhere(search) : undefined))
    .orderBy(asc(medicines.id))
    .limit(limit);
}

export type MedicineValues = Partial<Omit<MedicineRow, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>>;

/** Only real columns, with undefined dropped. */
const KNOWN = new Set(Object.keys(getTableColumns(medicines)));

function columns(values: Record<string, unknown>): MedicineValues {
  const known = KNOWN;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== undefined && known.has(k) && k !== 'id' && k !== 'tenantId') out[k] = v;
  return out as MedicineValues;
}

export async function createMedicine(tenantId: string, values: Record<string, unknown>, db: DbOrTx = getDb()): Promise<MedicineDoc> {
  const [row] = await db
    .insert(medicines)
    .values({ ...(columns(values) as typeof medicines.$inferInsert), id: newId(), tenantId })
    .returning();
  return medicineDoc(row);
}

/** Set `set` and clear `clear` on the clinic's medicine; returns the row before and after. */
export async function updateMedicine(
  tenantId: string,
  id: string,
  set: Record<string, unknown>,
  clear: string[],
  db: DbOrTx = getDb()
): Promise<{ before: MedicineRow; after: MedicineRow } | null> {
  const mid = hex(id);
  if (!mid) return null;
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(medicines).where(and(eq(medicines.tenantId, tenantId), eq(medicines.id, mid))).for('update');
    if (!before) return null;
    const values: Record<string, unknown> = { ...columns(set), updatedAt: new Date() };
    for (const k of clear) if (KNOWN.has(k)) values[k] = null;
    const [after] = await tx.update(medicines).set(values).where(eq(medicines.id, mid)).returning();
    return { before, after };
  });
}

/** Take a medicine off the list. 'already' when it is off it. */
export async function retireMedicine(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<MedicineRow | 'not-found' | 'already'> {
  const mid = hex(id);
  if (!mid) return 'not-found';
  const [row] = await db
    .update(medicines)
    .set({ active: false, updatedAt: new Date() })
    .where(and(eq(medicines.tenantId, tenantId), eq(medicines.id, mid), eq(medicines.active, true)))
    .returning();
  if (row) return row;
  const [exists] = await db.select({ id: medicines.id }).from(medicines).where(and(eq(medicines.tenantId, tenantId), eq(medicines.id, mid)));
  return exists ? 'already' : 'not-found';
}

// ── Medicines written on visits (the visit form's suggestions) ─────────────────────────────────

/**
 * Medicine names written on the clinic's latest 2000 visits (those with a medicine matching
 * `search`, when given), each with the dose, frequency and duration it was last written with.
 */
export async function visitMedicineNames(tenantId: string, search: string, db: DbOrTx = getDb()) {
  const p = search ? likeText(search) : null;
  const rows = await db.execute<{ name: string; dosage: string | null; frequency: string | null; duration: string | null }>(sql`
    with v as (
      select ${visits.id} as id, ${visits.date} as date from ${visits}
      where ${visits.tenantId} = ${tenantId}
        ${p ? sql`and exists (select 1 from ${visitTreatmentMedications} m where m.visit_id = ${visits.id} and m.name ilike ${p})` : sql``}
      order by ${visits.date} desc
      limit 2000
    )
    select distinct on (m.name) m.name, m.dosage, m.frequency, m.duration
    from v join ${visitTreatmentMedications} m on m.visit_id = v.id
    ${p ? sql`where m.name ilike ${p}` : sql``}
    order by m.name, v.date desc, m.position`);
  return [...rows];
}

/** The medicines written on the clinic's latest 1000 visits that have any, newest first, at most `limit`. */
export async function recentVisitMedicines(tenantId: string, limit: number, db: DbOrTx = getDb()) {
  const rows = await db.execute<{ name: string; dosage: string | null; frequency: string | null; duration: string | null; instructions: string | null }>(sql`
    with v as (
      select ${visits.id} as id, ${visits.date} as date from ${visits}
      where ${visits.tenantId} = ${tenantId}
        and exists (select 1 from ${visitTreatmentMedications} m where m.visit_id = ${visits.id})
      order by ${visits.date} desc
      limit 1000
    )
    select m.name, m.dosage, m.frequency, m.duration, m.instructions
    from v join ${visitTreatmentMedications} m on m.visit_id = v.id
    order by v.date desc, v.id, m.position
    limit ${limit}`);
  return [...rows];
}
