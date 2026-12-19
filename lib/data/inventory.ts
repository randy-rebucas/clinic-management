import 'server-only';

import { and, asc, count, desc, eq, gte, ilike, inArray, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { likeText } from '@/lib/db/search';
import { inventoryItems, inventoryMovements, medicines, repDeliveryLines, repStockLinks, users } from '@/lib/db/schema';
import { computeInventoryStatus, EXPIRY, expiryRange, type AdjustReason, type ExpiryKey, type InventorySort, type MovementType, type StockStatus } from '@/lib/inventory';

/**
 * Stock items and their ledger (Postgres). Replaces models/Inventory and models/InventoryMovement.
 * The model's hooks live here: a blank SKU is stored as null, every write recomputes `status`
 * (computeInventoryStatus), and an item moving into low-stock, out-of-stock or expired sends
 * the alert once the write has committed. API shape: Mongoose's lean item, `_id` for `id`,
 * `lastRestockedBy` for `lastRestockedById`, null columns left out.
 */

export type InventoryRow = typeof inventoryItems.$inferSelect;
export type MovementRow = typeof inventoryMovements.$inferSelect;
export type InventoryDoc = Record<string, any> & { _id: string; name: string; quantity: number; status: StockStatus };

/** Another item at this clinic has the SKU (inventory_items_tenant_sku_uq). */
export class SkuTakenError extends Error {
  constructor() {
    super('An inventory item with this SKU already exists');
    this.name = 'SkuTakenError';
  }
}

const lower = (id: string) => id.toLowerCase();
const hex = (id: unknown) => (typeof id === 'string' && isHexId(lower(id)) ? lower(id) : null);
const DAY = 86_400_000;
/** A date as a SQL parameter (raw fragments don't get the column's mapping). */
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

export function itemDoc(row: Partial<InventoryRow>): InventoryDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    if (key === 'id') doc._id = value;
    else if (key === 'lastRestockedById') doc.lastRestockedBy = value;
    else doc[key] = value;
  }
  return doc as InventoryDoc;
}

/**
 * The item as the inventory pages read it: `medicineId` as `{ _id, name, genericName }` when it
 * is one of this clinic's medicines (else null, as Mongoose's matched populate gave), and
 * `lastRestockedBy` as `{ _id, name }`.
 */
export async function populateItems(tenantId: string, docs: InventoryDoc[], db: DbOrTx = getDb()): Promise<InventoryDoc[]> {
  const medIds = [...new Set(docs.map((d) => d.medicineId).filter((v): v is string => typeof v === 'string'))];
  const userIds = [...new Set(docs.map((d) => d.lastRestockedBy).filter((v): v is string => typeof v === 'string'))];
  const [meds, people] = await Promise.all([
    medIds.length
      ? db
          .select({ id: medicines.id, name: medicines.name, genericName: medicines.genericName })
          .from(medicines)
          .where(and(eq(medicines.tenantId, tenantId), inArray(medicines.id, medIds)))
      : [],
    userIds.length ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : [],
  ]);
  const medById = new Map(meds.map((m) => [m.id, { _id: m.id, name: m.name, ...(m.genericName ? { genericName: m.genericName } : {}) }]));
  const userById = new Map(people.map((u) => [u.id, { _id: u.id, name: u.name }]));
  return docs.map((d) => ({
    ...d,
    ...(typeof d.medicineId === 'string' ? { medicineId: medById.get(d.medicineId) ?? null } : {}),
    ...(typeof d.lastRestockedBy === 'string' ? { lastRestockedBy: userById.get(d.lastRestockedBy) ?? null } : {}),
  }));
}

// ── Alerts ──────────────────────────────────────────────────────────────────────────────────

const ALERT_STATUSES: StockStatus[] = ['low-stock', 'out-of-stock', 'expired'];
export type StatusTransition = { id: string; tenantId: string | null; prev: StockStatus | null; next: StockStatus };

/** Alert only when an item moves INTO an alert state, not on every write while it stays there. */
export function alertOnTransitions(transitions: StatusTransition[]): void {
  for (const t of transitions) {
    if (!t.tenantId || !ALERT_STATUSES.includes(t.next) || t.prev === t.next) continue;
    import('@/lib/automations/inventory-alerts')
      .then(({ sendLowStockAlert }) =>
        sendLowStockAlert({ inventoryId: t.id, tenantId: t.tenantId!, alertType: t.next as 'low-stock' | 'out-of-stock' | 'expired', sendEmail: true, sendNotification: true })
      )
      .catch((error) => console.error('Error sending inventory alert:', error));
  }
}

/** Recompute a written row's status in the same transaction; returns the row as it now stands. */
async function settleStatus(row: InventoryRow, db: DbOrTx): Promise<InventoryRow> {
  const status = computeInventoryStatus({ quantity: row.quantity, reorderLevel: row.reorderLevel ?? undefined, expiryDate: row.expiryDate });
  if (status === row.status) return row;
  const [saved] = await db.update(inventoryItems).set({ status }).where(eq(inventoryItems.id, row.id)).returning();
  return saved;
}

// ── Reading ─────────────────────────────────────────────────────────────────────────────────

export type InventoryFilter = {
  category?: string;
  status?: string;
  /** Running low or already out. */
  reorder?: boolean;
  expiry?: ExpiryKey;
  search?: string;
};

function filterWhere(tenantId: string, f: InventoryFilter, now = new Date()): SQL {
  const where: (SQL | undefined)[] = [eq(inventoryItems.tenantId, tenantId)];
  if (f.category) where.push(eq(inventoryItems.category, f.category as InventoryRow['category']));
  if (f.reorder) where.push(inArray(inventoryItems.status, ['low-stock', 'out-of-stock']));
  else if (f.status) where.push(eq(inventoryItems.status, f.status as StockStatus));
  if (f.expiry) {
    const r = expiryRange(f.expiry, now);
    where.push(lt(inventoryItems.expiryDate, r.$lt), sql`${inventoryItems.quantity} > 0`);
    if (r.$gte) where.push(gte(inventoryItems.expiryDate, r.$gte));
  }
  if (f.search) {
    const p = likeText(f.search);
    where.push(or(ilike(inventoryItems.name, p), ilike(inventoryItems.sku, p), ilike(inventoryItems.supplier, p), ilike(inventoryItems.location, p)));
  }
  return and(...where)!;
}

const VALUE = sql<number>`coalesce(${inventoryItems.quantity}, 0) * coalesce(${inventoryItems.unitCost}, 0)`.mapWith(Number);
const COVER = sql`coalesce(${inventoryItems.quantity}, 0) / greatest(coalesce(${inventoryItems.reorderLevel}, 0), 1)`;
const RANK = sql`case ${inventoryItems.status} when 'out-of-stock' then 0 when 'expired' then 1 when 'low-stock' then 2 else 3 end`;

const SORTS: Record<InventorySort, SQL[]> = {
  urgent: [asc(RANK), asc(COVER), asc(inventoryItems.name)],
  name: [asc(inventoryItems.name)],
  expiry: [sql`${inventoryItems.expiryDate} is null`, asc(inventoryItems.expiryDate), asc(inventoryItems.name)],
  value: [desc(VALUE), asc(inventoryItems.name)],
};

/** Stock used up since `since` per item: medicines dispensed, and supplies marked used in the clinic. */
const USAGE = or(eq(inventoryMovements.type, 'dispense'), and(eq(inventoryMovements.type, 'adjustment'), eq(inventoryMovements.reasonCode, 'used')));

export async function usedSince(tenantId: string, itemIds: string[], since: Date, db: DbOrTx = getDb()): Promise<Map<string, number>> {
  if (!itemIds.length) return new Map();
  const rows = await db
    .select({ itemId: inventoryMovements.itemId, used: sql<number>`sum(-${inventoryMovements.change})`.mapWith(Number) })
    .from(inventoryMovements)
    .where(and(eq(inventoryMovements.tenantId, tenantId), inArray(inventoryMovements.itemId, itemIds), gte(inventoryMovements.createdAt, since), USAGE))
    .groupBy(inventoryMovements.itemId);
  return new Map(rows.map((r) => [r.itemId, r.used]));
}

/** One page of the inventory list, with each row's stock value and its use over the last 30 days. */
export async function listInventoryPage(
  tenantId: string,
  filter: InventoryFilter,
  opts: { sort: InventorySort; page: number; limit: number },
  db: DbOrTx = getDb()
) {
  const where = filterWhere(tenantId, filter);
  const [rows, [{ n }]] = await Promise.all([
    db
      .select({
        id: inventoryItems.id,
        name: inventoryItems.name,
        category: inventoryItems.category,
        sku: inventoryItems.sku,
        quantity: inventoryItems.quantity,
        unit: inventoryItems.unit,
        reorderLevel: inventoryItems.reorderLevel,
        reorderQuantity: inventoryItems.reorderQuantity,
        unitCost: inventoryItems.unitCost,
        supplier: inventoryItems.supplier,
        location: inventoryItems.location,
        expiryDate: inventoryItems.expiryDate,
        status: inventoryItems.status,
        value: VALUE,
      })
      .from(inventoryItems)
      .where(where)
      .orderBy(...(SORTS[opts.sort] ?? SORTS.urgent), asc(inventoryItems.id))
      .offset((opts.page - 1) * opts.limit)
      .limit(opts.limit),
    db.select({ n: count() }).from(inventoryItems).where(where),
  ]);
  const used = await usedSince(tenantId, rows.map((r) => r.id), new Date(Date.now() - 30 * DAY), db);
  return {
    rows: rows.map((r) => ({ ...itemDoc(r), value: r.value, used30: used.get(r.id) ?? 0 })),
    total: n,
  };
}

/** Every item matching the filter, by name, populated (the older unpaged list). */
export async function listInventoryItems(tenantId: string, filter: InventoryFilter, db: DbOrTx = getDb()): Promise<InventoryDoc[]> {
  const rows = await db.select().from(inventoryItems).where(filterWhere(tenantId, filter)).orderBy(asc(inventoryItems.name), asc(inventoryItems.id)).limit(5000);
  return populateItems(tenantId, rows.map(itemDoc), db);
}

export async function getInventoryRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<InventoryRow | null> {
  const iid = hex(id);
  if (!iid) return null;
  const [row] = await db.select().from(inventoryItems).where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.id, iid)));
  return row ?? null;
}

export async function getInventoryItem(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<InventoryDoc | null> {
  const row = await getInventoryRow(tenantId, id, db);
  return row ? (await populateItems(tenantId, [itemDoc(row)], db))[0] : null;
}

/** Medicine stock for the medicines page: name, link, quantity, unit and status of every medicine item. */
export async function medicineStock(tenantId: string, db: DbOrTx = getDb()) {
  return db
    .select({ id: inventoryItems.id, name: inventoryItems.name, medicineId: inventoryItems.medicineId, quantity: inventoryItems.quantity, unit: inventoryItems.unit, status: inventoryItems.status })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.category, 'medicine')))
    .limit(5000);
}

/** Up to 5 items whose name contains `name`, by name (a rep delivery's stock suggestions). */
export async function itemsNamedLike(tenantId: string, name: string, db: DbOrTx = getDb()) {
  const rows = await db
    .select({ id: inventoryItems.id, name: inventoryItems.name, quantity: inventoryItems.quantity, unit: inventoryItems.unit, expiryDate: inventoryItems.expiryDate, medicineId: inventoryItems.medicineId })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.tenantId, tenantId), ilike(inventoryItems.name, likeText(name))))
    .orderBy(asc(inventoryItems.name), asc(inventoryItems.id))
    .limit(5);
  return rows.map(itemDoc);
}

/** These items of this clinic, `{ _id, name, unit, quantity }` by id. */
export async function itemSummaries(tenantId: string, ids: string[], db: DbOrTx = getDb()) {
  const valid = [...new Set(ids.map(hex).filter((v): v is string => Boolean(v)))];
  if (!valid.length) return new Map<string, { _id: string; name: string; unit?: string; quantity: number }>();
  const rows = await db
    .select({ id: inventoryItems.id, name: inventoryItems.name, unit: inventoryItems.unit, quantity: inventoryItems.quantity })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.tenantId, tenantId), inArray(inventoryItems.id, valid)));
  return new Map(rows.map((r) => [r.id, itemDoc(r) as { _id: string; name: string; unit?: string; quantity: number }]));
}

/** Items by status with their value at cost, the 6 furthest under their reorder level, and stock on the shelf by expiry. */
export async function inventoryInsights(tenantId: string, now = new Date(), db: DbOrTx = getDb()) {
  const scope = eq(inventoryItems.tenantId, tenantId);
  const bucket = sql.join(
    [
      sql`case`,
      ...EXPIRY.map((e) => {
        const r = expiryRange(e.key, now);
        return r.$gte
          ? sql`when ${inventoryItems.expiryDate} < ${ts(r.$lt)} and ${inventoryItems.expiryDate} >= ${ts(r.$gte)} then ${e.key}`
          : sql`when ${inventoryItems.expiryDate} < ${ts(r.$lt)} then ${e.key}`;
      }),
      sql`end`,
    ],
    sql` `
  );
  const [statusRows, reorder, expiryRows] = await Promise.all([
    db
      .select({ status: inventoryItems.status, n: count(), value: sql<number>`coalesce(sum(${VALUE}), 0)`.mapWith(Number) })
      .from(inventoryItems)
      .where(scope)
      .groupBy(inventoryItems.status),
    db
      .select({
        id: inventoryItems.id,
        name: inventoryItems.name,
        quantity: inventoryItems.quantity,
        reorderLevel: inventoryItems.reorderLevel,
        reorderQuantity: inventoryItems.reorderQuantity,
        unit: inventoryItems.unit,
        status: inventoryItems.status,
      })
      .from(inventoryItems)
      .where(and(scope, inArray(inventoryItems.status, ['low-stock', 'out-of-stock'])))
      .orderBy(asc(COVER), asc(inventoryItems.name))
      .limit(6),
    db
      .select({ key: sql<string | null>`${bucket}`, n: count(), value: sql<number>`coalesce(sum(${VALUE}), 0)`.mapWith(Number) })
      .from(inventoryItems)
      .where(and(scope, sql`${inventoryItems.quantity} > 0`, lt(inventoryItems.expiryDate, expiryRange('180', now).$lt)))
      .groupBy(sql`1`),
  ]);
  return { statusRows, reorder: reorder.map(itemDoc), expiryRows };
}

// ── Ledger ──────────────────────────────────────────────────────────────────────────────────

export interface MovementInput {
  tenantId: string;
  itemId: string;
  type: MovementType;
  change: number;
  quantityAfter: number;
  reasonCode?: AdjustReason;
  reason?: string;
  unitCost?: number;
  supplier?: string;
  reference?: string;
  batchExpiry?: Date;
  prescriptionId?: string;
  prescriptionCode?: string;
  performedById?: string;
  performedByName?: string;
}

const trimmed = (v: string | undefined) => {
  const t = v?.trim();
  return t ? t : null;
};

/** Record a stock change. A change of 0 is not recorded. Runs in the caller's transaction. */
export async function recordMovement(input: MovementInput, db: DbOrTx = getDb()): Promise<void> {
  if (!input.change) return;
  await db.insert(inventoryMovements).values({
    id: newId(),
    tenantId: input.tenantId,
    itemId: lower(input.itemId),
    type: input.type,
    change: input.change,
    quantityAfter: input.quantityAfter,
    reasonCode: input.reasonCode ?? null,
    reason: trimmed(input.reason)?.slice(0, 2000) ?? null,
    unitCost: input.unitCost ?? null,
    supplier: trimmed(input.supplier),
    reference: trimmed(input.reference),
    batchExpiry: input.batchExpiry ?? null,
    prescriptionId: input.prescriptionId ? hex(input.prescriptionId) : null,
    prescriptionCode: input.prescriptionCode ?? null,
    performedById: input.performedById ? hex(input.performedById) : null,
    performedByName: input.performedByName ?? null,
  });
}

export function movementDoc(row: Partial<MovementRow> & { performedBy?: unknown }): Record<string, unknown> {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    if (key === 'id') doc._id = value;
    else if (key === 'itemId') doc.item = value;
    else if (key === 'prescriptionId') doc.prescription = value;
    else if (key === 'performedById') continue;
    else doc[key] = value;
  }
  return doc;
}

/**
 * An item's ledger for its history page: the newest `limit` lines (with who made them), the
 * count, the lines since `start` in order, the stock before `start`, and the use since `usedFrom`.
 */
export async function itemLedger(tenantId: string, itemId: string, opts: { limit: number; start: Date; usedFrom: Date }, db: DbOrTx = getDb()) {
  const scope = and(eq(inventoryMovements.tenantId, tenantId), eq(inventoryMovements.itemId, lower(itemId)));
  const [recent, [{ n }], inWindow, [prior], used] = await Promise.all([
    db
      .select({ m: inventoryMovements, by: { id: users.id, name: users.name } })
      .from(inventoryMovements)
      .leftJoin(users, eq(users.id, inventoryMovements.performedById))
      .where(scope)
      .orderBy(desc(inventoryMovements.createdAt), desc(inventoryMovements.id))
      .limit(opts.limit),
    db.select({ n: count() }).from(inventoryMovements).where(scope),
    db
      .select({ change: inventoryMovements.change, quantityAfter: inventoryMovements.quantityAfter, createdAt: inventoryMovements.createdAt })
      .from(inventoryMovements)
      .where(and(scope, gte(inventoryMovements.createdAt, opts.start)))
      .orderBy(asc(inventoryMovements.createdAt), asc(inventoryMovements.id)),
    db
      .select({ quantityAfter: inventoryMovements.quantityAfter })
      .from(inventoryMovements)
      .where(and(scope, lt(inventoryMovements.createdAt, opts.start)))
      .orderBy(desc(inventoryMovements.createdAt), desc(inventoryMovements.id))
      .limit(1),
    usedSince(tenantId, [lower(itemId)], opts.usedFrom, db),
  ]);
  return {
    movements: recent.map(({ m, by }) => ({
      ...movementDoc(m),
      ...(m.performedById ? { performedBy: by?.id ? { _id: by.id, name: by.name } : null } : {}),
    })),
    total: n,
    inWindow,
    prior: prior ?? null,
    used30: used.get(lower(itemId)) ?? 0,
  };
}

// ── Writing ─────────────────────────────────────────────────────────────────────────────────

/** This clinic has the medicine (a stock item may link only to the clinic's own). */
export async function clinicMedicineExists(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  const mid = hex(id);
  if (!mid) return false;
  const [row] = await db.select({ id: medicines.id }).from(medicines).where(and(eq(medicines.tenantId, tenantId), eq(medicines.id, mid)));
  return Boolean(row);
}

export type ItemInput = {
  medicineId?: string | null;
  name: string;
  category: InventoryRow['category'];
  sku?: string;
  quantity?: number;
  unit?: string;
  reorderLevel?: number;
  reorderQuantity?: number;
  unitCost?: number;
  supplier?: string;
  expiryDate?: Date | null;
  location?: string;
  notes?: string;
};

const skuOf = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Add an item and the opening stock as the first line of its history, in one transaction. */
export async function createItem(tenantId: string, input: ItemInput, performedById: string, db: DbOrTx = getDb()): Promise<InventoryRow> {
  let row: InventoryRow;
  try {
    row = await db.transaction(async (tx) => {
      const values = {
        id: newId(),
        tenantId,
        medicineId: input.medicineId ? hex(input.medicineId) : null,
        name: input.name.trim(),
        category: input.category,
        sku: skuOf(input.sku),
        quantity: input.quantity ?? 0,
        unit: trimmed(input.unit) ?? 'pieces',
        reorderLevel: input.reorderLevel ?? 10,
        reorderQuantity: input.reorderQuantity ?? 50,
        unitCost: input.unitCost ?? 0,
        supplier: trimmed(input.supplier),
        expiryDate: input.expiryDate ?? null,
        location: trimmed(input.location),
        notes: input.notes ?? null,
      };
      const status = computeInventoryStatus({ quantity: values.quantity, reorderLevel: values.reorderLevel, expiryDate: values.expiryDate });
      const [created] = await tx.insert(inventoryItems).values({ ...values, status }).returning();
      await recordMovement({ tenantId, itemId: created.id, type: 'opening', change: created.quantity, quantityAfter: created.quantity, performedById }, tx);
      return created;
    });
  } catch (error) {
    if (pgError(error)?.code === UNIQUE_VIOLATION) throw new SkuTakenError();
    throw error;
  }
  alertOnTransitions([{ id: row.id, tenantId: row.tenantId, prev: null, next: row.status }]);
  return row;
}

/** Item columns a stock change may set, by the field names the routes use. */
const SETTABLE = new Set([
  'medicineId', 'name', 'category', 'sku', 'quantity', 'unit', 'reorderLevel', 'reorderQuantity', 'unitCost',
  'supplier', 'expiryDate', 'location', 'notes', 'lastRestocked', 'lastRestockedBy',
]);
const TRIMMED = new Set(['name', 'unit', 'supplier', 'location']);

/** A Mongo-style `$set` / `$unset` from lib/inventory-stock's plan, as column values. */
export function itemColumns(set: Record<string, unknown> = {}, unset: Record<string, unknown> = {}): Partial<InventoryRow> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(set)) {
    if (!SETTABLE.has(key) || value === undefined) continue;
    if (key === 'lastRestockedBy') out.lastRestockedById = hex(value);
    else if (key === 'medicineId') out.medicineId = value === null ? null : hex(value);
    else if (key === 'sku') out.sku = skuOf(value);
    else if (TRIMMED.has(key) && typeof value === 'string') out[key] = value.trim();
    else out[key] = value;
  }
  for (const key of Object.keys(unset)) if (SETTABLE.has(key)) out[key === 'lastRestockedBy' ? 'lastRestockedById' : key] = null;
  return out as Partial<InventoryRow>;
}

export type PlannedStockWrite = {
  /** `quantity` must equal this, or be at least `$gte`. */
  guard: { quantity?: number | { $gte: number } };
  set: Partial<InventoryRow>;
  /** Added to the quantity. */
  inc?: number;
  lines: Array<Omit<MovementInput, 'tenantId' | 'itemId' | 'quantityAfter'> & { quantityAfter?: number }>;
};

export type StockWriteResult =
  | { ok: true; row: InventoryRow; before: InventoryRow }
  | { ok: false; reason: 'not-found' | 'guard' };

/**
 * Apply a stock change to one item in one transaction: the item is locked, the guard checked
 * against it, the change and the recomputed status written, and the ledger lines recorded (the
 * last ending at the saved stock). Alerts go out after commit.
 */
export async function writeStockChange(tenantId: string, itemId: string, plan: PlannedStockWrite, performedById: string, db: DbOrTx = getDb()): Promise<StockWriteResult> {
  const iid = hex(itemId);
  if (!iid) return { ok: false, reason: 'not-found' };
  let result: StockWriteResult;
  try {
    result = await db.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(inventoryItems)
        .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.id, iid)))
        .for('update');
      if (!before) return { ok: false, reason: 'not-found' } as const;
      const g = plan.guard.quantity;
      if (typeof g === 'number' && before.quantity !== g) return { ok: false, reason: 'guard' } as const;
      if (g && typeof g === 'object' && before.quantity < g.$gte) return { ok: false, reason: 'guard' } as const;

      const set: Record<string, unknown> = { ...plan.set, updatedAt: new Date() };
      if (plan.inc) set.quantity = sql`${inventoryItems.quantity} + ${plan.inc}`;
      const [written] = await tx.update(inventoryItems).set(set).where(eq(inventoryItems.id, iid)).returning();
      const row = await settleStatus(written, tx);
      for (let i = 0; i < plan.lines.length; i++) {
        const line = plan.lines[i];
        await recordMovement(
          { ...line, tenantId, itemId: iid, quantityAfter: i === plan.lines.length - 1 ? row.quantity : (line.quantityAfter ?? row.quantity), performedById },
          tx
        );
      }
      return { ok: true, row, before } as const;
    });
  } catch (error) {
    if (pgError(error)?.code === UNIQUE_VIOLATION) throw new SkuTakenError();
    throw error;
  }
  if (result.ok) alertOnTransitions([{ id: result.row.id, tenantId: result.row.tenantId, prev: result.before.status, next: result.row.status }]);
  return result;
}

/**
 * Remove an item. Its ledger goes with it (ON DELETE CASCADE); rep deliveries keep their lines
 * without the stock link, and the remembered stock choice for the next delivery is dropped.
 */
export async function deleteItem(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<InventoryRow | null> {
  const iid = hex(id);
  if (!iid) return null;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(inventoryItems)
      .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.id, iid)))
      .for('update');
    if (!row) return null;
    await tx.update(repDeliveryLines).set({ inventoryItemId: null }).where(eq(repDeliveryLines.inventoryItemId, iid));
    await tx.delete(repStockLinks).where(eq(repStockLinks.inventoryItemId, iid));
    await tx.delete(inventoryItems).where(eq(inventoryItems.id, iid));
    return row;
  });
}

// ── Dispensing ──────────────────────────────────────────────────────────────────────────────

/** The stock item a prescribed medicine draws from: one linked to the medicine, else an unlinked one with its name. */
export async function stockForMedicine(
  tenantId: string,
  med: { medicineId?: string | null; name?: string | null },
  db: DbOrTx = getDb()
): Promise<{ id: string; quantity: number } | null> {
  const name = String(med.name ?? '').trim();
  const byName = and(isNull(inventoryItems.medicineId), sql`lower(${inventoryItems.name}) = lower(${name})`);
  const mid = med.medicineId ? hex(String(med.medicineId)) : null;
  const [row] = await db
    .select({ id: inventoryItems.id, quantity: inventoryItems.quantity })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.category, 'medicine'), mid ? or(eq(inventoryItems.medicineId, mid), byName) : byName))
    .orderBy(sql`${inventoryItems.medicineId} is null`, asc(inventoryItems.id))
    .limit(1);
  return row ?? null;
}

/**
 * Hold these items until the transaction ends, always in id order, so two dispenses drawing from
 * the same items wait for each other instead of deadlocking.
 */
export async function lockStock(tenantId: string, itemIds: string[], tx: DbOrTx): Promise<void> {
  const ids = [...new Set(itemIds.map(lower))];
  if (!ids.length) return;
  await tx
    .select({ id: inventoryItems.id })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.tenantId, tenantId), inArray(inventoryItems.id, ids)))
    .orderBy(asc(inventoryItems.id))
    .for('update');
}

/**
 * Take `quantity` off an item if that much is there, with its status recomputed. Returns the
 * stock before and after, or null when short. Use inside the dispense transaction; collect the
 * transitions and pass them to alertOnTransitions after commit.
 */
export async function takeStock(tenantId: string, itemId: string, quantity: number, tx: DbOrTx): Promise<{ row: InventoryRow; prev: StockStatus } | null> {
  const [before] = await tx
    .select({ status: inventoryItems.status })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.id, lower(itemId))))
    .for('update');
  if (!before) return null;
  const [written] = await tx
    .update(inventoryItems)
    .set({ quantity: sql`${inventoryItems.quantity} - ${quantity}`, updatedAt: new Date() })
    .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.id, lower(itemId)), gte(inventoryItems.quantity, quantity)))
    .returning();
  if (!written) return null;
  return { row: await settleStatus(written, tx), prev: before.status };
}

// ── Automations ─────────────────────────────────────────────────────────────────────────────

/** Items in an alert state that hasn't been reported yet. */
export async function itemsAwaitingAlert(tenantId: string, limit: number, db: DbOrTx = getDb()) {
  return db
    .select({ id: inventoryItems.id, status: inventoryItems.status })
    .from(inventoryItems)
    .where(
      and(
        eq(inventoryItems.tenantId, tenantId),
        inArray(inventoryItems.status, ['low-stock', 'out-of-stock', 'expired']),
        sql`coalesce(${inventoryItems.stockAlertStatus}, '') <> ${inventoryItems.status}`
      )
    )
    .orderBy(asc(inventoryItems.id))
    .limit(limit);
}

export async function setStockAlertStatus(tenantId: string, id: string, status: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(inventoryItems).set({ stockAlertStatus: status }).where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.id, lower(id))));
}

/** Items expiring between `from` and `to` that aren't marked expired yet, soonest first. */
export async function itemsExpiringBetween(tenantId: string, from: Date, to: Date, limit: number, db: DbOrTx = getDb()) {
  return db
    .select({ id: inventoryItems.id, expiryDate: inventoryItems.expiryDate, expiryAlertsSent: inventoryItems.expiryAlertsSent, expiryAlertsFor: inventoryItems.expiryAlertsFor })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.tenantId, tenantId), gte(inventoryItems.expiryDate, from), lte(inventoryItems.expiryDate, to), ne(inventoryItems.status, 'expired')))
    .orderBy(asc(inventoryItems.expiryDate), asc(inventoryItems.id))
    .limit(limit);
}

export async function setExpiryAlerts(tenantId: string, id: string, sent: number[], forDate: Date, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(inventoryItems)
    .set({ expiryAlertsSent: sent, expiryAlertsFor: forDate })
    .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.id, lower(id))));
}

/** Items to reorder: running low or out, or with stock expiring before `horizon`. */
export async function reorderCandidates(tenantId: string, horizon: Date, limit: number, db: DbOrTx = getDb()): Promise<InventoryDoc[]> {
  const now = new Date();
  const scope = eq(inventoryItems.tenantId, tenantId);
  const [low, expiring] = await Promise.all([
    db
      .select()
      .from(inventoryItems)
      .where(and(scope, or(inArray(inventoryItems.status, ['low-stock', 'out-of-stock']), lte(inventoryItems.quantity, 0))))
      .orderBy(asc(inventoryItems.id))
      .limit(limit),
    db
      .select()
      .from(inventoryItems)
      .where(and(scope, lte(inventoryItems.expiryDate, horizon), gte(inventoryItems.expiryDate, now), sql`${inventoryItems.quantity} > 0`))
      .orderBy(asc(inventoryItems.id))
      .limit(limit),
  ]);
  const byId = new Map<string, InventoryRow>();
  for (const r of [...low, ...expiring]) byId.set(r.id, r);
  return [...byId.values()].map(itemDoc);
}
