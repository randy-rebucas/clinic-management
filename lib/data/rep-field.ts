import 'server-only';

import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, lte, ne, not, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { likeExact, likeText } from '@/lib/db/search';
import {
  medicalRepresentatives,
  medicalRepresentativeVisitProducts,
  medicalRepresentativeVisits,
  products,
  repAccessRequests,
  repDeliveries,
  repDeliveryLines,
  repStockLinks,
  repTenants,
  tenants,
} from '@/lib/db/schema';
import { ownedBy, repProfileWhere, type RepOwner } from '@/lib/data/rep-common';

/**
 * The rep app's field side (Postgres): the rep's visits (own log entries and bookings with
 * clinics), products, deliveries and the clinic's stock links; the clinic staff side of rep
 * visits and deliveries; and the few rep profile reads these need. Replaces models/
 * MedicalRepresentativeVisit, Product, RepDelivery and RepStockLink.
 *
 * API shape: what Mongoose `.lean()` gave: `_id`, the Mongo field names, a null column left out.
 * A visit's `productIds` (a join table) is left out when it has none (Mongo: unset by default).
 */

type VisitRow = typeof medicalRepresentativeVisits.$inferSelect;
type ProductRow = typeof products.$inferSelect;
type DeliveryRow = typeof repDeliveries.$inferSelect;
type LineRow = typeof repDeliveryLines.$inferSelect;

export type Doc = Record<string, any> & { _id: string };

const V = medicalRepresentativeVisits;
const VP = medicalRepresentativeVisitProducts;
const D = repDeliveries;
const L = repDeliveryLines;

export const ACTIVE_CLINIC_VISIT_STATUSES = ['requested', 'scheduled'] as const;

const lower = (id: string) => id.toLowerCase();
const ids = (values: unknown[]) => [...new Set(values.filter(Boolean).map((v) => lower(String(v))))].filter(isHexId);

function compact(row: Record<string, unknown>, renamed: Record<string, string> = {}, skip: string[] = []): Doc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined || skip.includes(key)) continue;
    doc[renamed[key] ?? key] = value;
  }
  return doc as Doc;
}

// ── Shapes ───────────────────────────────────────────────────────────────────────────────

/** A visit as the rep sees it (no aiBrief: select:false in Mongoose). */
export function repVisitDoc(row: Partial<VisitRow>, productIds: string[] = []): Doc {
  const doc = compact(row, { id: '_id' }, ['aiBrief']);
  if (productIds.length) doc.productIds = productIds;
  return doc;
}

export function productDoc(row: Partial<ProductRow>): Doc {
  return compact(row, { id: '_id' });
}

function lineDoc(l: LineRow): Record<string, unknown> {
  return compact(l, {}, ['id', 'deliveryId', 'position']);
}

export function deliveryDoc(row: Partial<DeliveryRow>, lines: LineRow[], skip: string[] = []): Doc {
  const doc = compact(row, { id: '_id' }, skip);
  doc.lines = lines.map(lineDoc);
  return doc;
}

async function productIdsOf(visitIds: string[], db: DbOrTx): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!visitIds.length) return out;
  const rows = await db.select().from(VP).where(inArray(VP.visitId, visitIds)).orderBy(asc(VP.visitId), asc(VP.position));
  for (const r of rows) out.set(r.visitId, [...(out.get(r.visitId) ?? []), r.productId]);
  return out;
}

async function visitDocs(rows: VisitRow[], db: DbOrTx): Promise<Doc[]> {
  const pids = await productIdsOf(rows.map((r) => r.id), db);
  return rows.map((r) => repVisitDoc(r, pids.get(r.id)));
}

async function linesOf(deliveryIds: string[], db: DbOrTx): Promise<Map<string, LineRow[]>> {
  const out = new Map<string, LineRow[]>();
  if (!deliveryIds.length) return out;
  const rows = await db.select().from(L).where(inArray(L.deliveryId, deliveryIds)).orderBy(asc(L.deliveryId), asc(L.position));
  for (const r of rows) out.set(r.deliveryId, [...(out.get(r.deliveryId) ?? []), r]);
  return out;
}

async function deliveryDocs(rows: DeliveryRow[], skip: string[], db: DbOrTx): Promise<Doc[]> {
  const lines = await linesOf(rows.map((r) => r.id), db);
  return rows.map((r) => deliveryDoc(r, lines.get(r.id) ?? [], skip));
}

// ── Rep profile reads ────────────────────────────────────────────────────────────────────

export type RepProfileForVisits = {
  _id: string;
  firstName: string;
  lastName: string;
  company?: string;
  tenantIds: string[];
  teamId?: string;
  subscription?: { expiresAt?: Date };
};

const tenantIdsSql = sql<string[]>`coalesce((select array_agg(rt.tenant_id order by rt.tenant_id) from ${repTenants} rt
  where rt.rep_id = ${sql.raw('"medical_representatives"."id"')}), '{}')`;

/** The rep's own profile, as the visit and delivery routes need it. */
export async function repProfileForVisits(owner: RepOwner, db: DbOrTx = getDb()): Promise<RepProfileForVisits | null> {
  const [row] = await db
    .select({
      id: medicalRepresentatives.id,
      firstName: medicalRepresentatives.firstName,
      lastName: medicalRepresentatives.lastName,
      company: medicalRepresentatives.company,
      teamId: medicalRepresentatives.teamId,
      expiresAt: medicalRepresentatives.subscriptionExpiresAt,
      tenantIds: tenantIdsSql,
    })
    .from(medicalRepresentatives)
    .where(repProfileWhere(owner))
    .limit(1);
  if (!row) return null;
  return {
    _id: row.id,
    firstName: row.firstName,
    lastName: row.lastName,
    ...(row.company != null ? { company: row.company } : {}),
    tenantIds: row.tenantIds ?? [],
    ...(row.teamId ? { teamId: row.teamId } : {}),
    subscription: row.expiresAt ? { expiresAt: row.expiresAt } : {},
  };
}

/** The clinics the rep works with (`tenantIds`), or null without a profile. */
export async function repTenantIdsOf(owner: RepOwner, db: DbOrTx = getDb()): Promise<string[] | null> {
  const [row] = await db.select({ tenantIds: tenantIdsSql }).from(medicalRepresentatives).where(repProfileWhere(owner)).limit(1);
  return row ? row.tenantIds ?? [] : null;
}

/** Home's profile header (no profile image: it can be a 2 MB data URI). */
export async function repDashboardProfile(owner: RepOwner, db: DbOrTx = getDb()): Promise<Doc | null> {
  const [row] = await db
    .select({
      id: medicalRepresentatives.id,
      firstName: medicalRepresentatives.firstName,
      lastName: medicalRepresentatives.lastName,
      company: medicalRepresentatives.company,
      title: medicalRepresentatives.title,
      territory: medicalRepresentatives.territory,
      isActivated: medicalRepresentatives.isActivated,
      status: medicalRepresentatives.status,
    })
    .from(medicalRepresentatives)
    .where(repProfileWhere(owner))
    .limit(1);
  return row ? compact(row, { id: '_id' }) : null;
}

/** Link the rep to a clinic (`$addToSet: { tenantIds }`). */
export async function addRepClinic(repId: string, tenantId: string, db: DbOrTx = getDb()): Promise<void> {
  if (!isHexId(repId) || !isHexId(tenantId)) return;
  await db.insert(repTenants).values({ repId: lower(repId), tenantId: lower(tenantId) }).onConflictDoNothing();
}

/** Unlink the rep from a clinic (`$pull: { tenantIds }`). */
export async function removeRepClinic(repId: string, tenantId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.delete(repTenants).where(and(eq(repTenants.repId, lower(repId)), eq(repTenants.tenantId, lower(tenantId))));
}

/** Count a closed clinic visit on the rep's performance counters. */
export async function bumpRepVisitMetrics(repId: string, outcome: 'completed' | 'cancelled', db: DbOrTx = getDb()): Promise<void> {
  if (!isHexId(repId)) return;
  const m = medicalRepresentatives;
  await db
    .update(m)
    .set({
      performanceTotalVisits: sql`coalesce(${m.performanceTotalVisits}, 0) + 1`,
      ...(outcome === 'completed'
        ? { performanceCompletedVisits: sql`coalesce(${m.performanceCompletedVisits}, 0) + 1` }
        : { performanceCancelledVisits: sql`coalesce(${m.performanceCancelledVisits}, 0) + 1` }),
      performanceLastUpdated: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(m.id, lower(repId)));
}

/** Rep user ids among these who switched push off in the app's settings. */
export async function mutedRepUserIds(userIds: string[], db: DbOrTx = getDb()): Promise<Set<string>> {
  const wanted = ids(userIds);
  if (!wanted.length) return new Set();
  const rows = await db
    .select({ userId: medicalRepresentatives.userId })
    .from(medicalRepresentatives)
    .where(and(inArray(medicalRepresentatives.userId, wanted), eq(medicalRepresentatives.notificationsEnabled, false)));
  return new Set(rows.map((r) => r.userId!).filter(Boolean));
}

// ── Clinics a rep can book ───────────────────────────────────────────────────────────────

export type ClinicTenant = { id: string; name: string; displayName: string | null; address: Record<string, any> | null };

/** One active clinic's name and address (null when it isn't active). */
export async function activeClinicTenant(id: string, db: DbOrTx = getDb()): Promise<ClinicTenant | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({ id: tenants.id, name: tenants.name, displayName: tenants.displayName, address: tenants.address })
    .from(tenants)
    .where(and(eq(tenants.id, lower(id)), eq(tenants.status, 'active')));
  return (row as ClinicTenant) ?? null;
}

/** A page of these clinics (active ones), by name, optionally matching name, display name or city. */
export async function activeClinicsPage(
  clinicIds: string[],
  search: string | undefined,
  skip: number,
  limit: number,
  db: DbOrTx = getDb()
): Promise<{ rows: ClinicTenant[]; total: number }> {
  const wanted = ids(clinicIds);
  if (!wanted.length) return { rows: [], total: 0 };
  const where = and(
    inArray(tenants.id, wanted),
    eq(tenants.status, 'active'),
    search
      ? or(ilike(tenants.name, likeText(search)), ilike(tenants.displayName, likeText(search)), sql`${tenants.address}->>'city' ilike ${likeText(search)}`)
      : undefined
  );
  const [rows, [{ n }]] = await Promise.all([
    db
      .select({ id: tenants.id, name: tenants.name, displayName: tenants.displayName, address: tenants.address })
      .from(tenants)
      .where(where)
      .orderBy(asc(tenants.name), asc(tenants.id))
      .offset(skip)
      .limit(limit),
    db.select({ n: count() }).from(tenants).where(where),
  ]);
  return { rows: rows as ClinicTenant[], total: n };
}

/** The clinics among these the rep (by user) has a pending access request with. */
export async function pendingAccessClinicIds(userId: string, clinicIds: string[], db: DbOrTx = getDb()): Promise<Set<string>> {
  const wanted = ids(clinicIds);
  if (!wanted.length) return new Set();
  const rows = await db
    .select({ tenantId: repAccessRequests.tenantId })
    .from(repAccessRequests)
    .where(and(eq(repAccessRequests.userId, lower(userId)), eq(repAccessRequests.status, 'pending'), inArray(repAccessRequests.tenantId, wanted)));
  return new Set(rows.map((r) => r.tenantId));
}

export type ClinicHistory = { lastDone: string | null; nextOpen: string | null; nextBooked: string | null };

/**
 * The rep's last completed day and next open "YYYY-MM-DD HH:mm" (from today on) with each clinic,
 * counting bookings (`clinicId`) and linked log entries (`linkedClinicId`); `nextBooked` from
 * bookings only. Visit days are UTC midnights.
 */
export async function clinicVisitHistory(
  owner: RepOwner,
  clinicIds: string[],
  todayStart: Date,
  db: DbOrTx = getDb()
): Promise<Map<string, ClinicHistory>> {
  const wanted = ids(clinicIds);
  if (!wanted.length) return new Map();
  const day = sql`to_char(${V.date} at time zone 'UTC', 'YYYY-MM-DD')`;
  const slot = sql`${day} || ' ' || ${V.time}`;
  const today = sql`${todayStart.toISOString()}::timestamptz`;
  const rows = await db
    .select({
      clinic: sql<string>`coalesce(${V.clinicId}, ${V.linkedClinicId})`,
      lastDone: sql<string | null>`max(case when ${V.status} = 'completed' then ${day} end)`,
      nextOpen: sql<string | null>`min(case when ${V.status} <> 'completed' and ${V.date} >= ${today} then ${slot} end)`,
      nextBooked: sql<string | null>`min(case when ${V.clinicId} is not null and ${V.status} <> 'completed' and ${V.date} >= ${today} then ${slot} end)`,
    })
    .from(V)
    .where(
      and(
        ownedBy(V.userId, V.tenantId, owner),
        or(inArray(V.clinicId, wanted), inArray(V.linkedClinicId, wanted)),
        inArray(V.status, ['completed', 'requested', 'scheduled'])
      )
    )
    .groupBy(sql`coalesce(${V.clinicId}, ${V.linkedClinicId})`);
  return new Map(rows.map((r) => [r.clinic, { lastDone: r.lastDone, nextOpen: r.nextOpen, nextBooked: r.nextBooked }]));
}

// ── Rep visits (the rep's side) ──────────────────────────────────────────────────────────

export type RepVisitFilters = {
  statuses?: string[];
  clinicId?: string;
  /** Only own log entries (no clinic). */
  own?: boolean;
  from?: Date;
  to?: Date;
};

function visitWhere(owner: RepOwner, f: RepVisitFilters, withStatus = true): SQL {
  return and(
    ownedBy(V.userId, V.tenantId, owner),
    withStatus && f.statuses?.length ? inArray(V.status, f.statuses as VisitRow['status'][]) : undefined,
    f.clinicId ? eq(V.clinicId, lower(f.clinicId)) : f.own ? isNull(V.clinicId) : undefined,
    f.from ? gte(V.date, f.from) : undefined,
    f.to ? lte(V.date, f.to) : undefined
  )!;
}

/** A page of the rep's visits (`desc`: newest first, latest time first). */
export async function listRepVisits(
  owner: RepOwner,
  f: RepVisitFilters,
  sort: 'asc' | 'desc',
  skip: number,
  limit: number,
  db: DbOrTx = getDb()
): Promise<{ data: Doc[]; total: number }> {
  const where = visitWhere(owner, f);
  const dir = sort === 'asc' ? asc : desc;
  const [rows, [{ n }]] = await Promise.all([
    db.select().from(V).where(where).orderBy(dir(V.date), dir(V.time), dir(V.createdAt), dir(V.id)).offset(skip).limit(limit),
    db.select({ n: count() }).from(V).where(where),
  ]);
  return { data: await visitDocs(rows, db), total: n };
}

/** Outcome counts for the Past screen: the filters without `status`, grouped by status and "before today". */
export async function repVisitOutcomeGroups(
  owner: RepOwner,
  f: RepVisitFilters,
  todayStart: Date,
  db: DbOrTx = getDb()
): Promise<{ _id: { status: string; past: boolean }; n: number }[]> {
  const past = sql<boolean>`${V.date} < ${todayStart.toISOString()}::timestamptz`;
  const rows = await db
    .select({ status: V.status, past, n: count() })
    .from(V)
    .where(visitWhere(owner, f, false))
    // By position: a repeated bound parameter isn't the same expression to Postgres.
    .groupBy(sql`1`, sql`2`);
  return rows.map((r) => ({ _id: { status: r.status, past: !!r.past }, n: r.n }));
}

export type RepVisitCurrent = {
  id: string;
  clinicId: string | null;
  linkedClinicId: string | null;
  medicalRepresentativeId: string | null;
  productIds: string[];
  date: Date;
  time: string;
  status: VisitRow['status'];
  clinicName: string;
  purpose: string;
};

/** The fields a visit edit checks against, or null when it isn't the rep's. */
export async function getRepVisitCurrent(owner: RepOwner, id: string, db: DbOrTx = getDb()): Promise<RepVisitCurrent | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({
      id: V.id,
      clinicId: V.clinicId,
      linkedClinicId: V.linkedClinicId,
      medicalRepresentativeId: V.medicalRepresentativeId,
      date: V.date,
      time: V.time,
      status: V.status,
      clinicName: V.clinicName,
      purpose: V.purpose,
    })
    .from(V)
    .where(and(ownedBy(V.userId, V.tenantId, owner), eq(V.id, lower(id))));
  if (!row) return null;
  return { ...row, productIds: (await productIdsOf([row.id], db)).get(row.id) ?? [] };
}

/** One of the rep's visits. */
export async function getRepVisit(owner: RepOwner, id: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  if (!isHexId(id)) return null;
  const rows = await db.select().from(V).where(and(ownedBy(V.userId, V.tenantId, owner), eq(V.id, lower(id))));
  return rows.length ? (await visitDocs(rows, db))[0] : null;
}

/** Whether the rep has an open booking with this clinic on this day (other than `excludeId`). */
export async function repHasOpenBooking(
  owner: RepOwner,
  clinicId: string,
  date: Date,
  excludeId?: string,
  db: DbOrTx = getDb()
): Promise<boolean> {
  const [row] = await db
    .select({ id: V.id })
    .from(V)
    .where(
      and(
        ownedBy(V.userId, V.tenantId, owner),
        eq(V.clinicId, lower(clinicId)),
        eq(V.date, date),
        inArray(V.status, [...ACTIVE_CLINIC_VISIT_STATUSES]),
        excludeId ? ne(V.id, lower(excludeId)) : undefined
      )
    )
    .limit(1);
  return !!row;
}

/** The rep's open bookings with this clinic from `from` on. */
export async function countOpenBookingsFrom(owner: RepOwner, clinicId: string, from: Date, db: DbOrTx = getDb()): Promise<number> {
  const [{ n }] = await db
    .select({ n: count() })
    .from(V)
    .where(
      and(
        ownedBy(V.userId, V.tenantId, owner),
        eq(V.clinicId, lower(clinicId)),
        inArray(V.status, [...ACTIVE_CLINIC_VISIT_STATUSES]),
        gte(V.date, from)
      )
    );
  return n;
}

/** Approved visits per start time at a clinic on a day (the stored UTC-midnight date). */
export async function bookedSlotCounts(clinicId: string, date: Date, excludeVisitId?: string, db: DbOrTx = getDb()): Promise<Record<string, number>> {
  if (!isHexId(clinicId)) return {};
  const rows = await db
    .select({ time: V.time, n: count() })
    .from(V)
    .where(
      and(
        eq(V.clinicId, lower(clinicId)),
        eq(V.date, date),
        eq(V.status, 'scheduled'),
        excludeVisitId && isHexId(excludeVisitId) ? ne(V.id, lower(excludeVisitId)) : undefined
      )
    )
    .groupBy(V.time);
  return Object.fromEntries(rows.map((r) => [r.time, r.n]));
}

export type NewRepVisit = {
  clinicId?: string;
  medicalRepresentativeId?: string;
  linkedClinicId?: string;
  clinicName: string;
  clinicLocation: string;
  purpose: string;
  date: Date;
  time: string;
  duration: number;
  status: VisitRow['status'];
  notes: string;
};

async function setVisitProducts(tx: DbOrTx, visitId: string, productIds: string[]) {
  await tx.delete(VP).where(eq(VP.visitId, visitId));
  if (productIds.length) {
    await tx.insert(VP).values(productIds.map((productId, position) => ({ visitId, productId: lower(productId), position })));
  }
}

export async function insertRepVisit(owner: RepOwner, values: NewRepVisit, productIds?: string[], db: DbOrTx = getDb()): Promise<Doc> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(V)
      .values({
        id: newId(),
        userId: owner.userId,
        tenantId: owner.tenantId,
        ...values,
        clinicId: values.clinicId ? lower(values.clinicId) : null,
        linkedClinicId: values.linkedClinicId ? lower(values.linkedClinicId) : null,
      })
      .returning();
    if (productIds?.length) await setVisitProducts(tx, row.id, productIds);
    return repVisitDoc(row, productIds ?? []);
  });
}

export type VisitChange = {
  set: Partial<Omit<typeof V.$inferInsert, 'id' | 'userId' | 'tenantId' | 'createdAt'>>;
  /** Columns cleared ($unset). */
  unset?: (keyof VisitRow)[];
  /** Replaces the visit's products when given. */
  productIds?: string[];
};

/**
 * Updates one of the rep's visits; `status` guards a race with the clinic answering at the same
 * moment. Null when no such visit (or its status moved on).
 */
export async function updateRepVisit(
  owner: RepOwner,
  id: string,
  change: VisitChange,
  status?: VisitRow['status'],
  db: DbOrTx = getDb()
): Promise<Doc | null> {
  if (!isHexId(id)) return null;
  const cleared = Object.fromEntries((change.unset ?? []).map((k) => [k, null]));
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(V)
      .set({ ...cleared, ...change.set, updatedAt: new Date() })
      .where(and(ownedBy(V.userId, V.tenantId, owner), eq(V.id, lower(id)), status ? eq(V.status, status) : undefined))
      .returning();
    if (!row) return null;
    if (change.productIds) await setVisitProducts(tx, row.id, change.productIds);
    return (await visitDocs([row], tx))[0];
  });
}

/** Statuses of the deliveries recorded against one of the rep's visits (at most 50). */
export async function visitDeliveryStatuses(owner: RepOwner, visitId: string, db: DbOrTx = getDb()): Promise<string[]> {
  if (!isHexId(visitId)) return [];
  const rows = await db
    .select({ status: D.status })
    .from(D)
    .where(and(ownedBy(D.userId, D.tenantId, owner), eq(D.visitId, lower(visitId))))
    .limit(50);
  return rows.map((r) => r.status);
}

/**
 * Deletes one of the rep's visits unless it is still open with a clinic. 'deleted', 'active'
 * (cancel it first) or 'missing'.
 */
export async function deleteRepVisit(owner: RepOwner, id: string, db: DbOrTx = getDb()): Promise<'deleted' | 'active' | 'missing'> {
  if (!isHexId(id)) return 'missing';
  const own = and(ownedBy(V.userId, V.tenantId, owner), eq(V.id, lower(id)));
  const [gone] = await db
    .delete(V)
    .where(and(own, not(and(isNotNull(V.clinicId), inArray(V.status, [...ACTIVE_CLINIC_VISIT_STATUSES]))!)))
    .returning({ id: V.id });
  if (gone) return 'deleted';
  const [open] = await db.select({ id: V.id }).from(V).where(own);
  return open ? 'active' : 'missing';
}

// ── AI brief and notes ───────────────────────────────────────────────────────────────────

/** A visit with its saved brief. */
export async function repVisitForBrief(owner: RepOwner, id: string, db: DbOrTx = getDb()) {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({
      _id: V.id,
      clinicId: V.clinicId,
      linkedClinicId: V.linkedClinicId,
      clinicName: V.clinicName,
      purpose: V.purpose,
      date: V.date,
      time: V.time,
      aiBrief: V.aiBrief,
    })
    .from(V)
    .where(and(ownedBy(V.userId, V.tenantId, owner), eq(V.id, lower(id))));
  return row ?? null;
}

/**
 * The rep's earlier visits with the same clinic (booked with it, linked to it, or an own entry
 * under the same name, case ignored) on or before `date`, latest first.
 */
export async function pastVisitsWithClinic(
  owner: RepOwner,
  visit: { _id: string; clinicName: string; date: Date; tenant: string | null },
  limit: number,
  db: DbOrTx = getDb()
) {
  const rows = await db
    .select({ id: V.id, date: V.date, status: V.status, purpose: V.purpose, notes: V.notes, clinicNote: V.clinicNote })
    .from(V)
    .where(
      and(
        ownedBy(V.userId, V.tenantId, owner),
        ne(V.id, visit._id),
        lte(V.date, visit.date),
        or(
          ilike(V.clinicName, likeExact(visit.clinicName.trim())),
          visit.tenant ? eq(V.clinicId, visit.tenant) : undefined,
          visit.tenant ? eq(V.linkedClinicId, visit.tenant) : undefined
        )
      )
    )
    .orderBy(desc(V.date), desc(V.time), desc(V.id))
    .limit(limit);
  const pids = await productIdsOf(rows.map((r) => r.id), db);
  return rows.map((r) => ({ ...r, productIds: pids.get(r.id) ?? [] }));
}

/** The rep's latest deliveries to a clinic: when, kind, status, items and the clinic's note. */
export async function deliveriesToClinic(owner: RepOwner, clinicId: string, limit: number, db: DbOrTx = getDb()) {
  const rows = await db
    .select({ id: D.id, createdAt: D.createdAt, kind: D.kind, status: D.status, clinicNote: D.clinicNote })
    .from(D)
    .where(and(ownedBy(D.userId, D.tenantId, owner), eq(D.clinicId, lower(clinicId))))
    .orderBy(desc(D.createdAt), desc(D.id))
    .limit(limit);
  const lines = await linesOf(rows.map((r) => r.id), db);
  return rows.map((r) => ({
    ...r,
    lines: (lines.get(r.id) ?? []).map((l) => ({ productName: l.productName, quantity: l.quantity, unit: l.unit })),
  }));
}

export async function saveVisitBrief(id: string, aiBrief: NonNullable<VisitRow['aiBrief']>, db: DbOrTx = getDb()): Promise<void> {
  await db.update(V).set({ aiBrief }).where(eq(V.id, lower(id)));
}

/** The clinic name of one of the rep's visits, or null. */
export async function repVisitClinicName(owner: RepOwner, id: string, db: DbOrTx = getDb()): Promise<string | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({ clinicName: V.clinicName })
    .from(V)
    .where(and(ownedBy(V.userId, V.tenantId, owner), eq(V.id, lower(id))));
  return row?.clinicName ?? null;
}

// ── Dashboard and team stats ─────────────────────────────────────────────────────────────

export type DashboardBounds = { todayStart: Date; monthStart: Date; nextMonthStart: Date; trendStart: Date; trendEnd: Date; expiryBefore: Date };

const DASH_VISIT_COLUMNS = {
  id: V.id,
  clinicId: V.clinicId,
  clinicName: V.clinicName,
  clinicLocation: V.clinicLocation,
  purpose: V.purpose,
  date: V.date,
  time: V.time,
  duration: V.duration,
  status: V.status,
  checkedInAt: V.checkedInAt,
};

/** Home's counts, next visits, today's route and the per-day trend. */
export async function repDashboardFigures(owner: RepOwner, b: DashboardBounds, todayLimit: number, db: DbOrTx = getDb()) {
  const own = ownedBy(V.userId, V.tenantId, owner);
  const t = (d: Date) => sql`${d.toISOString()}::timestamptz`;
  const inMonth = sql`${V.date} >= ${t(b.monthStart)} and ${V.date} < ${t(b.nextMonthStart)}`;
  const fromToday = sql`${V.date} >= ${t(b.todayStart)}`;
  const n = (cond: SQL) => sql<number>`count(*) filter (where ${cond})::int`;
  const [[counts], nextVisits, todayVisits, [productCounts], trend] = await Promise.all([
    db
      .select({
        totalVisits: sql<number>`count(*)::int`,
        visitsThisMonth: n(sql`${inMonth} and ${V.status} not in ('cancelled', 'declined')`),
        completedThisMonth: n(sql`${inMonth} and ${V.status} = 'completed'`),
        upcomingVisits: n(sql`${fromToday} and ${V.status} = 'scheduled'`),
        pendingRequests: n(sql`${fromToday} and ${V.status} = 'requested'`),
      })
      .from(V)
      .where(own),
    db
      .select(DASH_VISIT_COLUMNS)
      .from(V)
      .where(and(own, gte(V.date, b.todayStart), eq(V.status, 'scheduled')))
      .orderBy(asc(V.date), asc(V.time), asc(V.id))
      .limit(5),
    db
      .select(DASH_VISIT_COLUMNS)
      .from(V)
      .where(and(own, eq(V.date, b.todayStart), eq(V.status, 'scheduled')))
      .orderBy(asc(V.time), asc(V.id))
      .limit(todayLimit),
    db
      .select({
        activeProducts: sql<number>`count(*)::int`,
        expiringProducts: n(sql`${products.expiryDate} < ${t(b.expiryBefore)}`),
      })
      .from(products)
      .where(and(ownedBy(products.userId, products.tenantId, owner), eq(products.status, 'active'))),
    db
      .select({
        _id: V.date,
        completed: n(sql`${V.status} = 'completed'`),
        open: n(sql`${V.status} <> 'completed'`),
      })
      .from(V)
      .where(and(own, gte(V.date, b.trendStart), lt(V.date, b.trendEnd), inArray(V.status, ['completed', 'scheduled', 'requested'])))
      .groupBy(V.date),
  ]);
  return {
    counts: { ...counts, ...productCounts },
    nextVisits: nextVisits.map((r) => compact(r, { id: '_id' })),
    todayVisits: todayVisits.map((r) => compact(r, { id: '_id' })),
    trend,
  };
}

export type MemberStatsRow = {
  userId: string;
  visitsThisMonth: number;
  completedThisMonth: number;
  upcoming: number;
  pendingRequests: number;
  lastVisitAt: Date | null;
};

/** Each member's counts for the manager (see lib/rep-team-stats.ts). */
export async function memberVisitStats(
  userIds: string[],
  b: { today: Date; monthStart: Date; nextMonth: Date },
  db: DbOrTx = getDb()
): Promise<MemberStatsRow[]> {
  const wanted = ids(userIds);
  if (!wanted.length) return [];
  const t = (d: Date) => sql`${d.toISOString()}::timestamptz`;
  const inMonth = sql`${V.date} >= ${t(b.monthStart)} and ${V.date} < ${t(b.nextMonth)}`;
  const fromToday = sql`${V.date} >= ${t(b.today)}`;
  const n = (cond: SQL) => sql<number>`count(*) filter (where ${cond})::int`;
  const rows = await db
    .select({
      userId: V.userId,
      visitsThisMonth: n(sql`${inMonth} and ${V.status} not in ('cancelled', 'declined')`),
      completedThisMonth: n(sql`${inMonth} and ${V.status} = 'completed'`),
      upcoming: n(sql`${fromToday} and ${V.status} = 'scheduled'`),
      pendingRequests: n(sql`${fromToday} and ${V.status} = 'requested'`),
      lastVisitAt: sql<Date | string | null>`max(${V.date}) filter (where ${V.status} = 'completed')`,
    })
    .from(V)
    .where(inArray(V.userId, wanted))
    .groupBy(V.userId);
  return rows.map((r) => ({ ...r, lastVisitAt: r.lastVisitAt ? new Date(r.lastVisitAt) : null }));
}

// ── Reminders (medrep-reminders automation) ──────────────────────────────────────────────

export async function visitsDueReminder(from: Date, to: Date, limit: number, db: DbOrTx = getDb()) {
  return db
    .select({ _id: V.id, userId: V.userId, clinicName: V.clinicName, date: V.date, time: V.time })
    .from(V)
    .where(and(eq(V.status, 'scheduled'), gte(V.date, from), lte(V.date, to), isNull(V.reminderSentAt)))
    .limit(limit);
}

export async function markVisitsReminded(visitIds: string[], now: Date, db: DbOrTx = getDb()): Promise<void> {
  if (!visitIds.length) return;
  await db.update(V).set({ reminderSentAt: now }).where(inArray(V.id, visitIds));
}

export async function productsDueExpiryAlert(from: Date, to: Date, limit: number, db: DbOrTx = getDb()) {
  return db
    .select({ _id: products.id, userId: products.userId, name: products.name, expiryDate: products.expiryDate })
    .from(products)
    .where(and(eq(products.status, 'active'), gte(products.expiryDate, from), lte(products.expiryDate, to), isNull(products.expiryAlertSentAt)))
    .limit(limit);
}

export async function markProductsAlerted(productIds: string[], now: Date, db: DbOrTx = getDb()): Promise<void> {
  if (!productIds.length) return;
  await db.update(products).set({ expiryAlertSentAt: now }).where(inArray(products.id, productIds));
}

// ── Products ─────────────────────────────────────────────────────────────────────────────

export type ProductFilters = { status?: ProductRow['status']; search?: string; expiringBefore?: Date };
export type ProductSort = 'newest' | 'name' | 'expiry';

const PRODUCT_ORDER: Record<ProductSort, SQL[]> = {
  newest: [desc(products.createdAt), desc(products.id)],
  name: [asc(products.name), desc(products.createdAt), asc(products.id)],
  expiry: [asc(products.expiryDate), asc(products.name), asc(products.id)],
};

function productWhere(owner: RepOwner, f: ProductFilters): SQL {
  const rx = f.search ? likeText(f.search) : null;
  return and(
    ownedBy(products.userId, products.tenantId, owner),
    f.expiringBefore ? and(eq(products.status, 'active'), lt(products.expiryDate, f.expiringBefore)) : f.status ? eq(products.status, f.status) : undefined,
    rx ? or(ilike(products.name, rx), ilike(products.manufacturer, rx), ilike(products.category, rx)) : undefined
  )!;
}

export async function listRepProducts(
  owner: RepOwner,
  f: ProductFilters,
  sort: ProductSort,
  skip: number,
  limit: number,
  db: DbOrTx = getDb()
): Promise<{ data: Doc[]; total: number }> {
  const where = productWhere(owner, f);
  const [rows, [{ n }]] = await Promise.all([
    db.select().from(products).where(where).orderBy(...PRODUCT_ORDER[sort]).offset(skip).limit(limit),
    db.select({ n: count() }).from(products).where(where),
  ]);
  return { data: rows.map(productDoc), total: n };
}

/** The rep's active products counted by the first bucket whose bound their expiry falls before ('later' otherwise). */
export async function productExpiryBuckets(
  owner: RepOwner,
  buckets: { key: string; before: Date }[],
  db: DbOrTx = getDb()
): Promise<Record<string, number>> {
  const bucket = sql<string>`case ${sql.join(
    buckets.map((b) => sql`when ${products.expiryDate} < ${b.before.toISOString()}::timestamptz then ${b.key}`),
    sql` `
  )} else 'later' end`;
  const rows = await db
    .select({ key: bucket, n: count() })
    .from(products)
    .where(and(ownedBy(products.userId, products.tenantId, owner), eq(products.status, 'active')))
    .groupBy(sql`1`); // by position, as the bucket's bound parameters repeat
  return Object.fromEntries(rows.map((r) => [r.key, r.n]));
}

export async function getRepProduct(owner: RepOwner, id: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  if (!isHexId(id)) return null;
  const [row] = await db.select().from(products).where(and(ownedBy(products.userId, products.tenantId, owner), eq(products.id, lower(id))));
  return row ? productDoc(row) : null;
}

export type ProductValues = {
  name: string;
  category: string;
  manufacturer: string;
  description: string;
  dosage?: string;
  strength?: string;
  packaging: string;
  expiryDate: Date;
  status: ProductRow['status'];
  packSize?: { count: number; unit: string };
};

const productInsert = (owner: RepOwner, v: ProductValues) => ({
  id: newId(),
  userId: owner.userId,
  tenantId: owner.tenantId,
  name: v.name,
  category: v.category,
  manufacturer: v.manufacturer,
  description: v.description,
  dosage: v.dosage ?? null,
  strength: v.strength ?? null,
  packaging: v.packaging,
  expiryDate: v.expiryDate,
  status: v.status,
  packSize: v.packSize ?? null,
  specifications: [] as string[],
});

export async function insertRepProduct(owner: RepOwner, values: ProductValues, db: DbOrTx = getDb()): Promise<Doc> {
  const [row] = await db.insert(products).values(productInsert(owner, values)).returning();
  return productDoc(row);
}

export async function insertRepProducts(owner: RepOwner, values: ProductValues[], db: DbOrTx = getDb()): Promise<void> {
  if (values.length) await db.insert(products).values(values.map((v) => productInsert(owner, v)));
}

/** Name and strength of each of the rep's products (the import's duplicate check). */
export async function repProductKeys(owner: RepOwner, db: DbOrTx = getDb()): Promise<{ name: string; strength?: string }[]> {
  const rows = await db.select({ name: products.name, strength: products.strength }).from(products).where(ownedBy(products.userId, products.tenantId, owner));
  return rows.map((r) => (r.strength != null ? { name: r.name, strength: r.strength } : { name: r.name }));
}

export async function repProductExpiry(owner: RepOwner, id: string, db: DbOrTx = getDb()): Promise<{ expiryDate: Date } | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({ expiryDate: products.expiryDate })
    .from(products)
    .where(and(ownedBy(products.userId, products.tenantId, owner), eq(products.id, lower(id))));
  return row ?? null;
}

export async function updateRepProduct(
  owner: RepOwner,
  id: string,
  set: Partial<Omit<typeof products.$inferInsert, 'id' | 'userId' | 'tenantId' | 'createdAt'>>,
  db: DbOrTx = getDb()
): Promise<Doc | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .update(products)
    .set({ ...set, updatedAt: new Date() })
    .where(and(ownedBy(products.userId, products.tenantId, owner), eq(products.id, lower(id))))
    .returning();
  return row ? productDoc(row) : null;
}

/**
 * Deletes one of the rep's products. Visits drop it from their lists. A product on a delivery
 * record stays (the record names it): 'in-deliveries'.
 */
export async function deleteRepProduct(owner: RepOwner, id: string, db: DbOrTx = getDb()): Promise<'deleted' | 'missing' | 'in-deliveries'> {
  if (!isHexId(id)) return 'missing';
  return db.transaction(async (tx) => {
    const [own] = await tx
      .select({ id: products.id })
      .from(products)
      .where(and(ownedBy(products.userId, products.tenantId, owner), eq(products.id, lower(id))))
      .for('update');
    if (!own) return 'missing';
    const [onDelivery] = await tx.select({ id: L.id }).from(L).where(eq(L.productId, own.id)).limit(1);
    if (onDelivery) return 'in-deliveries';
    await tx.delete(VP).where(eq(VP.productId, own.id));
    await tx.delete(repStockLinks).where(eq(repStockLinks.productId, own.id));
    await tx.delete(products).where(eq(products.id, own.id));
    return 'deleted';
  });
}

/** How many of these ids are the rep's own active products. */
export async function countOwnActiveProducts(owner: RepOwner, productIds: string[], db: DbOrTx = getDb()): Promise<number> {
  const wanted = ids(productIds);
  if (!wanted.length) return 0;
  const [{ n }] = await db
    .select({ n: count() })
    .from(products)
    .where(and(ownedBy(products.userId, products.tenantId, owner), inArray(products.id, wanted), eq(products.status, 'active')));
  return n;
}

/** These of the rep's active products, with what a delivery line copies. */
export async function ownActiveProducts(owner: RepOwner, productIds: string[], db: DbOrTx = getDb()) {
  const wanted = ids(productIds);
  if (!wanted.length) return [];
  return db
    .select({ _id: products.id, name: products.name, strength: products.strength, expiryDate: products.expiryDate, packSize: products.packSize })
    .from(products)
    .where(and(ownedBy(products.userId, products.tenantId, owner), inArray(products.id, wanted), eq(products.status, 'active')));
}

/** The rep's products (name, strength, status): `activeOnly` sorts by name. */
export async function repProductNames(owner: RepOwner, opts: { activeOnly?: boolean; limit: number }, db: DbOrTx = getDb()) {
  return db
    .select({ _id: products.id, name: products.name, strength: products.strength, status: products.status })
    .from(products)
    .where(and(ownedBy(products.userId, products.tenantId, owner), opts.activeOnly ? eq(products.status, 'active') : undefined))
    .orderBy(...(opts.activeOnly ? [asc(products.name), asc(products.id)] : [asc(products.createdAt), asc(products.id)]))
    .limit(opts.limit);
}

// ── Deliveries (the rep's side) ──────────────────────────────────────────────────────────

export type DeliveryFilters = { visitId?: string; productId?: string; clinicId?: string; status?: DeliveryRow['status'] };

/** A page of the rep's deliveries, newest first (no tenantId, respondedBy). */
export async function listRepDeliveries(
  owner: RepOwner,
  f: DeliveryFilters,
  skip: number,
  limit: number,
  db: DbOrTx = getDb()
): Promise<{ data: Doc[]; total: number }> {
  const where = and(
    ownedBy(D.userId, D.tenantId, owner),
    f.visitId ? eq(D.visitId, lower(f.visitId)) : undefined,
    f.clinicId ? eq(D.clinicId, lower(f.clinicId)) : undefined,
    f.status ? eq(D.status, f.status) : undefined,
    f.productId
      ? sql`exists (select 1 from ${L} where ${L.deliveryId} = ${sql.raw('"rep_deliveries"."id"')} and ${L.productId} = ${lower(f.productId)})`
      : undefined
  );
  const [rows, [{ n }]] = await Promise.all([
    db.select().from(D).where(where).orderBy(desc(D.createdAt), desc(D.id)).offset(skip).limit(limit),
    db.select({ n: count() }).from(D).where(where),
  ]);
  return { data: await deliveryDocs(rows, ['tenantId', 'respondedBy'], db), total: n };
}

export type NewDeliveryLine = {
  productId: string;
  productName: string;
  strength?: string | null;
  quantity: number;
  unit: string;
  lotNumber?: string;
  expiryDate?: Date | null;
  packSize?: { count: number; unit: string } | null;
};

export type NewDelivery = {
  medicalRepresentativeId: string;
  repName: string;
  repCompany?: string;
  clinicId: string;
  clinicName: string;
  visitId: string;
  kind: DeliveryRow['kind'];
  note?: string;
  lines: NewDeliveryLine[];
};

/** Records a delivery (returned without tenantId, as the rep app gets it). */
export async function insertRepDelivery(owner: RepOwner, d: NewDelivery, db: DbOrTx = getDb()): Promise<Doc> {
  return db.transaction(async (tx) => {
    const { lines, ...head } = d;
    const [row] = await tx
      .insert(D)
      .values({
        id: newId(),
        userId: owner.userId,
        tenantId: owner.tenantId,
        ...head,
        repCompany: head.repCompany ?? null,
        note: head.note ?? null,
        clinicId: lower(head.clinicId),
        visitId: lower(head.visitId),
      })
      .returning();
    const lineRows = await tx
      .insert(L)
      .values(
        lines.map((l, position) => ({
          id: newId(),
          deliveryId: row.id,
          position,
          productId: lower(l.productId),
          productName: l.productName,
          strength: l.strength ?? null,
          quantity: l.quantity,
          unit: l.unit,
          lotNumber: l.lotNumber ?? null,
          expiryDate: l.expiryDate ?? null,
          packSize: l.packSize ?? null,
        }))
      )
      .returning();
    return deliveryDoc(row, lineRows, ['tenantId']);
  });
}

/** Cancels one of the rep's pending deliveries: 'cancelled', 'closed' (already answered) or 'missing'. */
export async function cancelRepDelivery(owner: RepOwner, id: string, db: DbOrTx = getDb()): Promise<'cancelled' | 'closed' | 'missing'> {
  if (!isHexId(id)) return 'missing';
  const own = and(ownedBy(D.userId, D.tenantId, owner), eq(D.id, lower(id)));
  const [done] = await db
    .update(D)
    .set({ status: 'cancelled', updatedAt: new Date() })
    .where(and(own, eq(D.status, 'pending')))
    .returning({ id: D.id });
  if (done) return 'cancelled';
  const [exists] = await db.select({ id: D.id }).from(D).where(own);
  return exists ? 'closed' : 'missing';
}

// ── The clinic's side: rep visits ────────────────────────────────────────────────────────

/** Visit fields a clinic never sees: the rep's private notes and our bookkeeping. */
const CLINIC_HIDDEN_VISIT = ['notes', 'reminderSentAt', 'tenantId', 'aiBrief'];

async function populateClinicVisits(rows: VisitRow[], db: DbOrTx): Promise<Doc[]> {
  const pids = await productIdsOf(rows.map((r) => r.id), db);
  const repIds = ids(rows.map((r) => r.medicalRepresentativeId));
  const allProducts = [...new Set([...pids.values()].flat())];
  const [reps, prods] = await Promise.all([
    repIds.length
      ? db
          .select({
            id: medicalRepresentatives.id,
            firstName: medicalRepresentatives.firstName,
            lastName: medicalRepresentatives.lastName,
            title: medicalRepresentatives.title,
            company: medicalRepresentatives.company,
            territory: medicalRepresentatives.territory,
            phone: medicalRepresentatives.phone,
            email: medicalRepresentatives.email,
          })
          .from(medicalRepresentatives)
          .where(inArray(medicalRepresentatives.id, repIds))
      : Promise.resolve([]),
    allProducts.length
      ? db
          .select({
            id: products.id,
            name: products.name,
            category: products.category,
            manufacturer: products.manufacturer,
            description: products.description,
            dosage: products.dosage,
            strength: products.strength,
            packaging: products.packaging,
            expiryDate: products.expiryDate,
            specifications: products.specifications,
          })
          .from(products)
          .where(inArray(products.id, allProducts))
      : Promise.resolve([]),
  ]);
  const repMap = new Map(reps.map((r) => [r.id, compact(r, { id: '_id' })]));
  const productMap = new Map(prods.map((p) => [p.id, compact(p, { id: '_id' })]));
  return rows.map((r) => {
    const doc = compact(r, { id: '_id' }, CLINIC_HIDDEN_VISIT);
    if (r.medicalRepresentativeId) doc.medicalRepresentativeId = repMap.get(r.medicalRepresentativeId) ?? null;
    const list = pids.get(r.id);
    if (list?.length) doc.productIds = list.map((id) => productMap.get(id)).filter(Boolean);
    return doc;
  });
}

export type ClinicVisitFilters = { status?: VisitRow['status']; from?: Date; to?: Date };

/** A page of rep visits booked with this clinic, with the rep and their product sheets. */
export async function listClinicRepVisits(
  clinicId: string,
  f: ClinicVisitFilters,
  sort: 'asc' | 'desc',
  skip: number,
  limit: number,
  db: DbOrTx = getDb()
): Promise<{ data: Doc[]; total: number; counts: Record<string, number> }> {
  const base = eq(V.clinicId, lower(clinicId));
  const where = and(base, f.status ? eq(V.status, f.status) : undefined, f.from ? gte(V.date, f.from) : undefined, f.to ? lte(V.date, f.to) : undefined);
  const dir = sort === 'asc' ? asc : desc;
  const [rows, [{ n }], counts] = await Promise.all([
    db.select().from(V).where(where).orderBy(dir(V.date), dir(V.time), dir(V.id)).offset(skip).limit(limit),
    db.select({ n: count() }).from(V).where(where),
    db.select({ status: V.status, n: count() }).from(V).where(base).groupBy(V.status),
  ]);
  return { data: await populateClinicVisits(rows, db), total: n, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
}

/** One rep visit booked with this clinic, populated as in the list. */
export async function getClinicRepVisit(clinicId: string, id: string, db: DbOrTx = getDb()): Promise<Doc | null> {
  if (!isHexId(id)) return null;
  const rows = await db.select().from(V).where(and(eq(V.clinicId, lower(clinicId)), eq(V.id, lower(id))));
  return rows.length ? (await populateClinicVisits(rows, db))[0] : null;
}

/** The fields the clinic's answer checks against. */
export async function clinicRepVisitState(clinicId: string, id: string, db: DbOrTx = getDb()) {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select({ status: V.status, date: V.date, time: V.time, medicalRepresentativeId: V.medicalRepresentativeId, checkedInAt: V.checkedInAt })
    .from(V)
    .where(and(eq(V.clinicId, lower(clinicId)), eq(V.id, lower(id))));
  return row ?? null;
}

/**
 * The clinic's answer, guarded on the status read (and, for a check-in, on not checked in yet).
 * The updated visit as the rep's record (for the rep's notification), or null on a race.
 */
export async function answerClinicRepVisit(
  clinicId: string,
  id: string,
  status: VisitRow['status'],
  set: Partial<typeof V.$inferInsert>,
  notCheckedIn: boolean,
  db: DbOrTx = getDb()
): Promise<Doc | null> {
  const [row] = await db
    .update(V)
    .set({ ...set, updatedAt: new Date() })
    .where(and(eq(V.clinicId, lower(clinicId)), eq(V.id, lower(id)), eq(V.status, status), notCheckedIn ? isNull(V.checkedInAt) : undefined))
    .returning();
  return row ? repVisitDoc(row) : null;
}

// ── The clinic's side: deliveries and stock links ────────────────────────────────────────

/** A page of the deliveries reps recorded for this clinic (no tenantId, userId), with status counts. */
export async function listClinicDeliveries(
  clinicId: string,
  status: DeliveryRow['status'] | undefined,
  skip: number,
  limit: number,
  db: DbOrTx = getDb()
): Promise<{ data: Doc[]; total: number; counts: Record<string, number> }> {
  const base = eq(D.clinicId, lower(clinicId));
  const where = and(base, status ? eq(D.status, status) : undefined);
  const dir = status === 'pending' ? asc : desc;
  const [rows, [{ n }], counts] = await Promise.all([
    db.select().from(D).where(where).orderBy(dir(D.createdAt), dir(D.id)).offset(skip).limit(limit),
    db.select({ n: count() }).from(D).where(where),
    db.select({ status: D.status, n: count() }).from(D).where(base).groupBy(D.status),
  ]);
  return { data: await deliveryDocs(rows, ['tenantId', 'userId'], db), total: n, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
}

/** Date, time and purpose of these visits, by id. */
export async function visitWhenById(visitIds: string[], db: DbOrTx = getDb()): Promise<Map<string, { date: Date; time: string; purpose: string }>> {
  const wanted = ids(visitIds);
  if (!wanted.length) return new Map();
  const rows = await db.select({ id: V.id, date: V.date, time: V.time, purpose: V.purpose }).from(V).where(inArray(V.id, wanted));
  return new Map(rows.map((r) => [r.id, { date: r.date, time: r.time, purpose: r.purpose }]));
}

/** This clinic's remembered stock choices for these products. */
export async function stockLinksFor(tenantId: string, productIds: string[], db: DbOrTx = getDb()) {
  const wanted = ids(productIds);
  if (!wanted.length) return [];
  return db
    .select({ productId: repStockLinks.productId, deliveryUnit: repStockLinks.deliveryUnit, unitsPerPack: repStockLinks.unitsPerPack, inventoryItemId: repStockLinks.inventoryItemId })
    .from(repStockLinks)
    .where(and(eq(repStockLinks.tenantId, lower(tenantId)), inArray(repStockLinks.productId, wanted)));
}

/** Remember the clinic's stock choice for a product and delivery unit. */
export async function upsertStockLink(
  tenantId: string,
  v: { productId: string; deliveryUnit: string; inventoryItemId: string; unitsPerPack: number; updatedBy: string },
  db: DbOrTx = getDb()
): Promise<void> {
  const now = new Date();
  await db
    .insert(repStockLinks)
    .values({ id: newId(), tenantId: lower(tenantId), ...v, productId: lower(v.productId), inventoryItemId: lower(v.inventoryItemId), updatedBy: lower(v.updatedBy) })
    .onConflictDoUpdate({
      target: [repStockLinks.tenantId, repStockLinks.productId, repStockLinks.deliveryUnit],
      set: { inventoryItemId: lower(v.inventoryItemId), unitsPerPack: v.unitsPerPack, updatedBy: lower(v.updatedBy), updatedAt: now },
    });
}

/** A delivery to this clinic: status and lines (as docs). */
export async function clinicDeliveryState(clinicId: string, id: string, db: DbOrTx = getDb()) {
  if (!isHexId(id)) return null;
  const [row] = await db.select({ id: D.id, status: D.status }).from(D).where(and(eq(D.clinicId, lower(clinicId)), eq(D.id, lower(id))));
  if (!row) return null;
  return { status: row.status, lines: ((await linesOf([row.id], db)).get(row.id) ?? []).map(lineDoc) };
}

/**
 * Answers a pending delivery (claimed while still pending, so a second admin can't receive it
 * twice). `receivedQuantities`: per line, on receive. The full delivery, or null on a race.
 */
export async function answerClinicDelivery(
  clinicId: string,
  id: string,
  set: { status: 'received' | 'rejected'; respondedAt: Date; respondedBy: string; clinicNote?: string },
  receivedQuantities: number[] | null,
  db: DbOrTx = getDb()
): Promise<Doc | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(D)
      .set({ ...set, respondedBy: lower(set.respondedBy), updatedAt: new Date() })
      .where(and(eq(D.clinicId, lower(clinicId)), eq(D.id, lower(id)), eq(D.status, 'pending')))
      .returning();
    if (!row) return null;
    if (receivedQuantities) {
      for (const [position, receivedQuantity] of receivedQuantities.entries()) {
        await tx.update(L).set({ receivedQuantity }).where(and(eq(L.deliveryId, row.id), eq(L.position, position)));
      }
    }
    return (await deliveryDocs([row], [], tx))[0];
  });
}

/** Where a received line's units went in stock. */
export async function setDeliveryLineStock(
  deliveryId: string,
  stocked: { position: number; inventoryItemId: string; unitsPerPack: number; stockQuantity: number }[],
  db: DbOrTx = getDb()
): Promise<void> {
  if (!stocked.length) return;
  await db.transaction(async (tx) => {
    for (const s of stocked) {
      await tx
        .update(L)
        .set({ inventoryItemId: lower(s.inventoryItemId), unitsPerPack: s.unitsPerPack, stockQuantity: s.stockQuantity })
        .where(and(eq(L.deliveryId, lower(deliveryId)), eq(L.position, s.position)));
    }
    await tx.update(D).set({ updatedAt: new Date() }).where(eq(D.id, lower(deliveryId)));
  });
}
