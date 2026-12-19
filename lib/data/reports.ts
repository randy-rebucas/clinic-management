import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import type { InvoiceTaxBreakdown } from '@/lib/db/schema';

/**
 * The staff reports and dashboards: read-only aggregations over invoices, visits, appointments
 * and stock. Replaces the Mongo aggregation pipelines in app/api/reports/*.
 *
 * Written as SQL with explicit table aliases: these are correlated, multi-table reads, and the
 * clinic-local day is `to_char(<instant> at time zone <tz>, 'YYYY-MM-DD')`, grouped by position
 * because the zone is a bound parameter.
 */

const hex = (id: unknown): string => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : '');
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;
const num = (v: unknown) => Number(v ?? 0) || 0;

async function rows<T>(db: DbOrTx, query: SQL): Promise<T[]> {
  return [...(await db.execute(query))] as unknown as T[];
}

/** First and last name of a patient registered with the clinic, as a jsonb object, or null. */
const patientOf = (patientCol: SQL, tenantId: string) => sql`(
  select jsonb_build_object('_id', p.id, 'firstName', p.first_name, 'lastName', p.last_name)
  from patients p
  where p.id = ${patientCol}
    and exists (select 1 from patient_tenants pt where pt.patient_id = p.id and pt.tenant_id = ${tenantId}))`;

type PersonName = { _id: string; firstName?: string | null; lastName?: string | null } | null;

// ---------------------------------------------------------------------------------------------
// BIR books
// ---------------------------------------------------------------------------------------------

export interface BirBookRow {
  _id: string;
  serialNo: string;
  issuedAt: string;
  invoiceNumber: string | null;
  status: string;
  total: number;
  taxBreakdown: InvoiceTaxBreakdown | null;
  discounts: { type: string; amount: number | null; idNumber: string | null }[];
  patient: PersonName;
}

/** Invoices with a BIR serial issued in [start, end], in issue order, at most `limit`. */
export async function birBookRows(tenantId: string, tz: string, start: Date, end: Date, limit: number, db: DbOrTx = getDb()): Promise<BirBookRow[]> {
  const tid = hex(tenantId);
  const list = await rows<Omit<BirBookRow, 'total'> & { total: string | number }>(
    db,
    sql`select i.id as "_id", i.bir_serial_no as "serialNo",
          to_char(i.bir_issued_at at time zone ${tz}, 'YYYY-MM-DD') as "issuedAt",
          i.invoice_number as "invoiceNumber", i.status, coalesce(i.total, 0) as total,
          i.tax_breakdown as "taxBreakdown",
          coalesce((select jsonb_agg(jsonb_build_object('type', d.type, 'amount', d.amount, 'idNumber', d.id_number) order by d.position)
                    from invoice_discounts d where d.invoice_id = i.id), '[]'::jsonb) as discounts,
          ${patientOf(sql`i.patient_id`, tid)} as patient
        from invoices i
        where i.tenant_id = ${tid} and i.bir_serial_no is not null
          and i.bir_issued_at >= ${ts(start)} and i.bir_issued_at <= ${ts(end)}
        order by i.bir_issued_at, i.id
        limit ${limit}`
  );
  return list.map((r) => ({
    ...r,
    total: num(r.total),
    discounts: r.discounts.map((d) => ({ ...d, amount: d.amount == null ? null : num(d.amount) })),
  }));
}

// ---------------------------------------------------------------------------------------------
// Income
// ---------------------------------------------------------------------------------------------

export interface IncomeFigures {
  billed: number;
  invoices: number;
  stillOwed: number;
  discounts: number;
  tax: number;
  professionalFees: number;
  refunded: { count: number; amount: number };
  billedByDay: Map<string, number>;
  byCategory: Map<string, number>;
  collected: number;
  payments: number;
  collectedByDay: Map<string, number>;
  byMethod: Map<string, number>;
}

/**
 * Billed = invoices raised in the window (refunded ones apart); collected = payments dated in the
 * window on invoices that aren't refunded.
 */
export async function incomeFigures(tenantId: string, tz: string, start: Date, end: Date, db: DbOrTx = getDb()): Promise<IncomeFigures> {
  const tid = hex(tenantId);
  const billedWindow = sql`i.tenant_id = ${tid} and i.created_at >= ${ts(start)} and i.created_at <= ${ts(end)}`;
  const paidWindow = sql`i.tenant_id = ${tid} and i.status <> 'refunded' and p.date >= ${ts(start)} and p.date <= ${ts(end)}`;
  const [[totals], billedDays, categories, [paid], paidDays, methods] = await Promise.all([
    rows<Record<string, string | number>>(
      db,
      sql`select
            coalesce(sum(i.total) filter (where i.status <> 'refunded'), 0) as billed,
            count(*) filter (where i.status <> 'refunded') as invoices,
            coalesce(sum(i.outstanding_balance) filter (where i.status in ('unpaid', 'partial')), 0) as "stillOwed",
            coalesce(sum((select sum(d.amount) from invoice_discounts d where d.invoice_id = i.id)) filter (where i.status <> 'refunded'), 0) as discounts,
            coalesce(sum(i.tax) filter (where i.status <> 'refunded'), 0) as tax,
            coalesce(sum(i.professional_fee) filter (where i.status <> 'refunded'), 0) as "professionalFees",
            count(*) filter (where i.status = 'refunded') as "refundedCount",
            coalesce(sum(i.total_paid) filter (where i.status = 'refunded'), 0) as "refundedAmount"
          from invoices i where ${billedWindow}`
    ),
    rows<{ k: string; v: string }>(
      db,
      sql`select to_char(i.created_at at time zone ${tz}, 'YYYY-MM-DD') as k, coalesce(sum(i.total), 0) as v
          from invoices i where ${billedWindow} and i.status <> 'refunded' group by 1`
    ),
    rows<{ k: string; v: string }>(
      db,
      sql`select coalesce(it.category, 'other') as k, coalesce(sum(it.total), 0) as v
          from invoices i join invoice_items it on it.invoice_id = i.id
          where ${billedWindow} and i.status <> 'refunded' group by 1`
    ),
    rows<{ v: string; n: string }>(
      db,
      sql`select coalesce(sum(p.amount), 0) as v, count(*) as n
          from invoices i join invoice_payments p on p.invoice_id = i.id where ${paidWindow}`
    ),
    rows<{ k: string; v: string }>(
      db,
      sql`select to_char(p.date at time zone ${tz}, 'YYYY-MM-DD') as k, sum(p.amount) as v
          from invoices i join invoice_payments p on p.invoice_id = i.id where ${paidWindow} group by 1`
    ),
    rows<{ k: string; v: string }>(
      db,
      sql`select p.method as k, sum(p.amount) as v
          from invoices i join invoice_payments p on p.invoice_id = i.id where ${paidWindow} group by 1`
    ),
  ]);
  const toMap = (list: { k: string; v: string }[]) => new Map(list.map((r) => [r.k, num(r.v)]));
  return {
    billed: num(totals?.billed),
    invoices: num(totals?.invoices),
    stillOwed: num(totals?.stillOwed),
    discounts: num(totals?.discounts),
    tax: num(totals?.tax),
    professionalFees: num(totals?.professionalFees),
    refunded: { count: num(totals?.refundedCount), amount: num(totals?.refundedAmount) },
    billedByDay: toMap(billedDays),
    byCategory: toMap(categories),
    collected: num(paid?.v),
    payments: num(paid?.n),
    collectedByDay: toMap(paidDays),
    byMethod: toMap(methods),
  };
}

// ---------------------------------------------------------------------------------------------
// HMO claims
// ---------------------------------------------------------------------------------------------

export interface HmoClaimFigures {
  byStatus: Map<string, { n: number; amount: number }>;
  byInsurer: { insurer: string; claims: number; amount: number; open: number; rejected: number; paid: number }[];
  avgDaysPending: number | null;
  oldest: {
    _id: string;
    invoiceNumber: string | null;
    createdAt: Date;
    ageDays: number;
    claimStatus: string;
    claimAmount: number;
    provider: string;
    claimNumber: string | null;
    patient?: PersonName;
  }[];
}

/**
 * Every invoice billed to an insurer, as it stands at `now`: no status recorded is pending, and
 * the amount claimed is the covered amount, or the total when none was entered.
 */
export async function hmoClaimFigures(tenantId: string, now: Date, db: DbOrTx = getDb()): Promise<HmoClaimFigures> {
  const tid = hex(tenantId);
  const claims = sql`(
    select i.*, coalesce(i.insurance_status, 'pending') as claim_status,
      case when coalesce(i.insurance_coverage_amount, 0) > 0 then i.insurance_coverage_amount else coalesce(i.total, 0) end as claim_amount,
      floor(extract(epoch from (${ts(now)} - i.created_at)) / 86400) as age_days
    from invoices i
    where i.tenant_id = ${tid} and coalesce(i.insurance_provider, '') <> '' and i.status <> 'refunded') c`;
  const [byStatus, byInsurer, [waiting], oldest] = await Promise.all([
    rows<{ k: string; n: string; amount: string }>(db, sql`select c.claim_status as k, count(*) as n, sum(c.claim_amount) as amount from ${claims} group by 1`),
    rows<{ insurer: string; claims: string; amount: string; open: string; rejected: string; paid: string }>(
      db,
      sql`select trim(c.insurance_provider) as insurer, count(*) as claims, sum(c.claim_amount) as amount,
            coalesce(sum(c.claim_amount) filter (where c.claim_status in ('pending', 'approved')), 0) as open,
            count(*) filter (where c.claim_status = 'rejected') as rejected,
            coalesce(sum(c.claim_amount) filter (where c.claim_status = 'paid'), 0) as paid
          from ${claims} group by 1 order by open desc, amount desc limit 20`
    ),
    rows<{ avg: string | null }>(db, sql`select avg(c.age_days) as avg from ${claims} where c.claim_status = 'pending'`),
    rows<HmoClaimFigures['oldest'][number] & { claimAmount: string; ageDays: string }>(
      db,
      sql`select c.id as "_id", c.invoice_number as "invoiceNumber", c.created_at as "createdAt", c.age_days as "ageDays",
            c.claim_status as "claimStatus", c.claim_amount as "claimAmount", c.insurance_provider as provider,
            c.insurance_claim_number as "claimNumber", ${patientOf(sql`c.patient_id`, tid)} as patient
          from ${claims} where c.claim_status in ('pending', 'approved') order by c.created_at, c.id limit 10`
    ),
  ]);
  return {
    byStatus: new Map(byStatus.map((r) => [r.k, { n: num(r.n), amount: num(r.amount) }])),
    byInsurer: byInsurer.map((r) => ({
      insurer: r.insurer,
      claims: num(r.claims),
      amount: num(r.amount),
      open: num(r.open),
      rejected: num(r.rejected),
      paid: num(r.paid),
    })),
    avgDaysPending: waiting?.avg == null ? null : num(waiting.avg),
    oldest: oldest.map(({ patient, ...r }) => ({
      ...r,
      createdAt: new Date(r.createdAt),
      ageDays: num(r.ageDays),
      claimAmount: num(r.claimAmount),
      ...(patient ? { patient } : {}),
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Consultations
// ---------------------------------------------------------------------------------------------

export interface ConsultationFigures {
  cancelled: number;
  byDay: Map<string, number>;
  byType: Map<string, number>;
  byStatus: Map<string, number>;
  /** Up to 12 providers with the most visits: the provider's name in the clinic, or null. */
  byProvider: { providerId: string | null; name: string | null; n: number }[];
}

export async function consultationFigures(tenantId: string, tz: string, start: Date, end: Date, db: DbOrTx = getDb()): Promise<ConsultationFigures> {
  const tid = hex(tenantId);
  const window = sql`v.tenant_id = ${tid} and v.date >= ${ts(start)} and v.date <= ${ts(end)}`;
  const kept = sql`${window} and v.status <> 'cancelled'`;
  const [[cancelled], byDay, byType, byStatus, byProvider] = await Promise.all([
    rows<{ n: string }>(db, sql`select count(*) as n from visits v where ${window} and v.status = 'cancelled'`),
    rows<{ k: string; n: string }>(db, sql`select to_char(v.date at time zone ${tz}, 'YYYY-MM-DD') as k, count(*) as n from visits v where ${kept} group by 1`),
    rows<{ k: string; n: string }>(db, sql`select coalesce(v.visit_type, 'consultation') as k, count(*) as n from visits v where ${kept} group by 1`),
    rows<{ k: string; n: string }>(db, sql`select v.status as k, count(*) as n from visits v where ${kept} group by 1`),
    rows<{ providerId: string | null; name: string | null; n: string }>(
      db,
      sql`select v.provider_id as "providerId", count(*) as n,
            (select u.name from users u where u.id = v.provider_id and u.tenant_id = ${tid}) as name
          from visits v where ${kept} group by v.provider_id order by 2 desc limit 12`
    ),
  ]);
  const toMap = (list: { k: string; n: string }[]) => new Map(list.map((r) => [r.k, num(r.n)]));
  return {
    cancelled: num(cancelled?.n),
    byDay: toMap(byDay),
    byType: toMap(byType),
    byStatus: toMap(byStatus),
    byProvider: byProvider.map((r) => ({ ...r, n: num(r.n) })),
  };
}

// ---------------------------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------------------------

export interface InventoryFigures {
  byCategory: { category: string; items: number; value: number }[];
  byStatus: Map<string, number>;
  topValue: { _id: string; name: string; quantity: number; unit: string | null; value: number }[];
  mostUsed: { _id: string; name: string; unit: string | null; unitCost: number | null; used: number }[];
  restocks: { moves: number; cost: number };
  lost: { moves: number; cost: number };
}

/** Stock as it stands, and what moved in the window from the stock ledger. */
export async function inventoryFigures(tenantId: string, start: Date, end: Date, db: DbOrTx = getDb()): Promise<InventoryFigures> {
  const tid = hex(tenantId);
  const value = sql`coalesce(it.quantity, 0) * coalesce(it.unit_cost, 0)`;
  const moves = sql`(
    select m.*, case
        when m.type = 'dispense' then 'used'
        when m.type = 'adjustment' and m.reason_code = 'used' then 'used'
        when m.type = 'adjustment' and m.reason_code in ('damaged', 'expired') then 'lost'
        when m.type = 'restock' then 'restocked'
        else 'other' end as kind
    from inventory_movements m
    where m.tenant_id = ${tid} and m.created_at >= ${ts(start)} and m.created_at <= ${ts(end)}) m`;
  const [byCategory, byStatus, topValue, used, totals] = await Promise.all([
    rows<{ category: string; items: string; value: string }>(
      db,
      sql`select it.category, count(*) as items, coalesce(sum(${value}), 0) as value from inventory_items it where it.tenant_id = ${tid} group by 1`
    ),
    rows<{ k: string; n: string }>(db, sql`select it.status as k, count(*) as n from inventory_items it where it.tenant_id = ${tid} group by 1`),
    rows<{ _id: string; name: string; quantity: string; unit: string | null; value: string }>(
      db,
      sql`select it.id as "_id", it.name, it.quantity, it.unit, ${value} as value
          from inventory_items it where it.tenant_id = ${tid} order by 5 desc, it.id limit 8`
    ),
    rows<{ _id: string; name: string; unit: string | null; unitCost: string | null; used: string }>(
      db,
      sql`select u.item_id as "_id", it.name, it.unit, it.unit_cost as "unitCost", u.used
          from (select m.item_id, sum(-m.change) as used from ${moves} where m.kind = 'used' group by m.item_id order by 2 desc limit 10) u
          join inventory_items it on it.id = u.item_id
          order by u.used desc, u.item_id`
    ),
    rows<{ kind: string; moves: string; cost: string }>(
      db,
      sql`select m.kind, count(*) as moves, coalesce(sum(abs(m.change) * coalesce(m.unit_cost, 0)), 0) as cost
          from ${moves} where m.kind in ('restocked', 'lost') group by 1`
    ),
  ]);
  const total = (kind: string) => {
    const r = totals.find((t) => t.kind === kind);
    return { moves: num(r?.moves), cost: num(r?.cost) };
  };
  return {
    byCategory: byCategory.map((r) => ({ category: r.category, items: num(r.items), value: num(r.value) })),
    byStatus: new Map(byStatus.map((r) => [r.k, num(r.n)])),
    topValue: topValue.map((r) => ({ ...r, quantity: num(r.quantity), value: num(r.value) })),
    mostUsed: used.map((r) => ({ ...r, unitCost: r.unitCost == null ? null : num(r.unitCost), used: num(r.used) })),
    restocks: total('restocked'),
    lost: total('lost'),
  };
}

// ---------------------------------------------------------------------------------------------
// Dashboards
// ---------------------------------------------------------------------------------------------

/** Whose appointments and visits: the clinic's, or a doctor's own (profile or provider). */
export type WorkScope = { kind: 'clinic' } | { kind: 'doctor'; userId: string; doctorProfileId: string | null };

function appointmentScope(scope: WorkScope): SQL {
  if (scope.kind === 'clinic') return sql`true`;
  const uid = hex(scope.userId);
  return scope.doctorProfileId ? sql`(a.doctor_id = ${hex(scope.doctorProfileId)} or a.provider_id = ${uid})` : sql`false`;
}
const visitScope = (scope: WorkScope): SQL => (scope.kind === 'clinic' ? sql`true` : sql`v.provider_id = ${hex(scope.userId)}`);

export async function activeDoctorCount(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [r] = await rows<{ n: string }>(db, sql`select count(*) as n from doctors d where d.tenant_id = ${hex(tenantId)} and d.status = 'active'`);
  return num(r?.n);
}

export async function appointmentCount(
  tenantId: string,
  opts: { start: Date; end: Date; statuses?: string[]; scope?: WorkScope },
  db: DbOrTx = getDb()
): Promise<number> {
  const [r] = await rows<{ n: string }>(
    db,
    sql`select count(*) as n from appointments a
        where a.tenant_id = ${hex(tenantId)} and a.appointment_date >= ${ts(opts.start)} and a.appointment_date <= ${ts(opts.end)}
          and ${opts.statuses ? sql`a.status in (${sql.join(opts.statuses.map((s) => sql`${s}`), sql`, `)})` : sql`true`}
          and ${appointmentScope(opts.scope ?? { kind: 'clinic' })}`
  );
  return num(r?.n);
}

/** Visits in the window that weren't cancelled. */
export async function visitCount(tenantId: string, start: Date, end: Date, db: DbOrTx = getDb()): Promise<number> {
  const [r] = await rows<{ n: string }>(
    db,
    sql`select count(*) as n from visits v
        where v.tenant_id = ${hex(tenantId)} and v.date >= ${ts(start)} and v.date <= ${ts(end)} and v.status <> 'cancelled'`
  );
  return num(r?.n);
}

export interface InvoiceDashboardFigures {
  revenue: number;
  billed: number;
  outstanding: number;
  outstandingCount: number;
  /** Payments on the invoices raised in the window, by method. */
  paymentsByMethod: Record<string, number>;
}

/** Paid and billed on invoices raised in the window, and everything still owed. */
export async function invoiceDashboardFigures(tenantId: string, start: Date, end: Date, db: DbOrTx = getDb()): Promise<InvoiceDashboardFigures> {
  const tid = hex(tenantId);
  const raised = sql`i.tenant_id = ${tid} and i.created_at >= ${ts(start)} and i.created_at <= ${ts(end)}`;
  const [[period], [owed], methods] = await Promise.all([
    rows<{ revenue: string; billed: string }>(db, sql`select coalesce(sum(i.total_paid), 0) as revenue, coalesce(sum(i.total), 0) as billed from invoices i where ${raised}`),
    rows<{ outstanding: string; n: string }>(
      db,
      sql`select coalesce(sum(i.outstanding_balance), 0) as outstanding, count(*) as n from invoices i where i.tenant_id = ${tid} and i.status in ('unpaid', 'partial')`
    ),
    rows<{ k: string; v: string }>(
      db,
      sql`select p.method as k, coalesce(sum(p.amount), 0) as v from invoices i join invoice_payments p on p.invoice_id = i.id where ${raised} group by 1`
    ),
  ]);
  return {
    revenue: num(period?.revenue),
    billed: num(period?.billed),
    outstanding: num(owed?.outstanding),
    outstandingCount: num(owed?.n),
    paymentsByMethod: Object.fromEntries(methods.map((r) => [r.k, num(r.v)])),
  };
}

/** Invoices raised in the window, per status: count, paid and still owed (the accountant's card). */
export async function invoiceStatusSummary(tenantId: string, start: Date, end: Date, db: DbOrTx = getDb()) {
  const list = await rows<{ status: string; count: string; totalPaid: string; outstanding: string }>(
    db,
    sql`select i.status, count(*) as count, coalesce(sum(i.total_paid), 0) as "totalPaid", coalesce(sum(i.outstanding_balance), 0) as outstanding
        from invoices i where i.tenant_id = ${hex(tenantId)} and i.created_at >= ${ts(start)} and i.created_at <= ${ts(end)} group by 1`
  );
  return list.map((r) => ({ status: r.status, count: num(r.count), totalPaid: num(r.totalPaid), outstanding: num(r.outstanding) }));
}

export interface DashboardAppointment {
  _id: string;
  appointmentCode: string | null;
  date: Date | null;
  time: string | null;
  duration: number | null;
  status: string;
  patient: PersonName;
  doctor: PersonName;
}

/**
 * Appointments in (after, until] or [from, until], with the patient (when registered with the
 * clinic) and the doctor (when the clinic's), by date and time.
 */
export async function dashboardAppointments(
  tenantId: string,
  opts: { from?: Date; after?: Date; until: Date; statuses?: string[]; scope?: WorkScope; limit: number },
  db: DbOrTx = getDb()
): Promise<DashboardAppointment[]> {
  const tid = hex(tenantId);
  const list = await rows<DashboardAppointment>(
    db,
    sql`select a.id as "_id", a.appointment_code as "appointmentCode", a.appointment_date as date, a.appointment_time as time,
          a.duration, a.status, ${patientOf(sql`a.patient_id`, tid)} as patient,
          (select jsonb_build_object('_id', d.id, 'firstName', d.first_name, 'lastName', d.last_name)
             from doctors d where d.id = a.doctor_id and d.tenant_id = ${tid}) as doctor
        from appointments a
        where a.tenant_id = ${tid}
          and ${opts.from ? sql`a.appointment_date >= ${ts(opts.from)}` : sql`a.appointment_date > ${ts(opts.after!)}`}
          and a.appointment_date <= ${ts(opts.until)}
          and ${opts.statuses ? sql`a.status in (${sql.join(opts.statuses.map((s) => sql`${s}`), sql`, `)})` : sql`true`}
          and ${appointmentScope(opts.scope ?? { kind: 'clinic' })}
        order by a.appointment_date, a.appointment_time, a.id
        limit ${opts.limit}`
  );
  return list.map((r) => ({ ...r, date: r.date ? new Date(r.date) : null }));
}

/** A doctor's latest visits in the window, with the patient and the first diagnosis. */
export async function providerVisits(tenantId: string, userId: string, start: Date, end: Date, limit: number, db: DbOrTx = getDb()) {
  const tid = hex(tenantId);
  const list = await rows<{ _id: string; date: string; patient: PersonName; diagnosis: string | null }>(
    db,
    sql`select v.id as "_id", v.date, ${patientOf(sql`v.patient_id`, tid)} as patient,
          (select coalesce(nullif(dx.description, ''), dx.code) from visit_diagnoses dx where dx.visit_id = v.id
             order by dx.primary desc, dx.position limit 1) as diagnosis
        from visits v
        where v.tenant_id = ${tid} and v.provider_id = ${hex(userId)} and v.date >= ${ts(start)} and v.date <= ${ts(end)}
        order by v.date desc, v.id desc limit ${limit}`
  );
  return list.map((r) => ({ ...r, date: new Date(r.date) }));
}

/** The doctor profile linked to a clinic user, if any. */
export async function doctorProfileOf(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<string | null> {
  const [r] = await rows<{ id: string | null }>(db, sql`select u.doctor_profile_id as id from users u where u.id = ${hex(userId)} and u.tenant_id = ${hex(tenantId)}`);
  return r?.id ?? null;
}

export interface DashboardTrend {
  appointments: Map<string, number>;
  visits: Map<string, number>;
  collected: Map<string, number>;
  billed: Map<string, number>;
}

/** Per clinic-local day in the window: appointments and visits (not cancelled), money in and billed. */
export async function dashboardTrend(
  tenantId: string,
  tz: string,
  start: Date,
  end: Date,
  opts: { scope: WorkScope; appointments: boolean; visits: boolean; money: boolean },
  db: DbOrTx = getDb()
): Promise<DashboardTrend> {
  const tid = hex(tenantId);
  const empty = Promise.resolve([] as { k: string; v: string }[]);
  const [appts, visits, collected, billed] = await Promise.all([
    opts.appointments
      ? rows<{ k: string; v: string }>(
          db,
          sql`select to_char(a.appointment_date at time zone ${tz}, 'YYYY-MM-DD') as k, count(*) as v from appointments a
              where a.tenant_id = ${tid} and a.appointment_date >= ${ts(start)} and a.appointment_date <= ${ts(end)}
                and a.status <> 'cancelled' and ${appointmentScope(opts.scope)} group by 1`
        )
      : empty,
    opts.visits
      ? rows<{ k: string; v: string }>(
          db,
          sql`select to_char(v.date at time zone ${tz}, 'YYYY-MM-DD') as k, count(*) as v from visits v
              where v.tenant_id = ${tid} and v.date >= ${ts(start)} and v.date <= ${ts(end)}
                and v.status <> 'cancelled' and ${visitScope(opts.scope)} group by 1`
        )
      : empty,
    opts.money
      ? rows<{ k: string; v: string }>(
          db,
          sql`select to_char(p.date at time zone ${tz}, 'YYYY-MM-DD') as k, coalesce(sum(p.amount), 0) as v
              from invoices i join invoice_payments p on p.invoice_id = i.id
              where i.tenant_id = ${tid} and p.date >= ${ts(start)} and p.date <= ${ts(end)} group by 1`
        )
      : empty,
    opts.money
      ? rows<{ k: string; v: string }>(
          db,
          sql`select to_char(i.created_at at time zone ${tz}, 'YYYY-MM-DD') as k, coalesce(sum(i.total), 0) as v from invoices i
              where i.tenant_id = ${tid} and i.created_at >= ${ts(start)} and i.created_at <= ${ts(end)} group by 1`
        )
      : empty,
  ]);
  const toMap = (list: { k: string; v: string }[]) => new Map(list.map((r) => [r.k, num(r.v)]));
  return { appointments: toMap(appts), visits: toMap(visits), collected: toMap(collected), billed: toMap(billed) };
}

/** Appointments in the window by status. */
export async function appointmentStatusMix(tenantId: string, start: Date, end: Date, scope: WorkScope, db: DbOrTx = getDb()): Promise<Record<string, number>> {
  const list = await rows<{ k: string; v: string }>(
    db,
    sql`select a.status as k, count(*) as v from appointments a
        where a.tenant_id = ${hex(tenantId)} and a.appointment_date >= ${ts(start)} and a.appointment_date <= ${ts(end)}
          and ${appointmentScope(scope)} group by 1`
  );
  return Object.fromEntries(list.map((r) => [r.k, num(r.v)]));
}
