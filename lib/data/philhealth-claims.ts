import 'server-only';

import { and, asc, count, desc, eq, ilike, inArray, isNotNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { patientInTenant } from '@/lib/db/scope';
import { likeText } from '@/lib/db/search';
import { invoices, patients } from '@/lib/db/schema';
import { roundMoney } from '@/lib/invoice-totals';
import { philhealthOf, type InvoiceRow } from '@/lib/data/invoices';
import {
  DEADLINES,
  SETTLED_STATUSES,
  WAITS,
  daysLeftToFile,
  deadlineOf,
  filingWindow,
  waitOf,
  type ClaimRow,
  type DeadlineKey,
  type PhilhealthInsights,
  type SettledStatus,
  type WaitKey,
} from '@/lib/philhealth';

/**
 * PhilHealth claims (Postgres): the `philhealth_*` columns of invoices. Replaces
 * lib/philhealth-claims.ts on models/Invoice.
 */

const DAY = 86_400_000;
const OPEN = ['draft', 'returned', 'filed'] as const;
/** Claims still in hand are listed whole up to this many; the figures count them all. */
export const OPEN_CLAIMS_LIMIT = 2000;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : undefined);

type ClaimSource = { inv: InvoiceRow; patientName: string | null; patientId: string | null };

function toRow({ inv, patientName, patientId }: ClaimSource, filingDays: number, now: Date): ClaimRow {
  const ph = philhealthOf(inv)!;
  const open = ph.status === 'draft' || ph.status === 'returned';
  const w = filingWindow(ph as Parameters<typeof filingWindow>[0], filingDays);
  return {
    invoiceId: inv.id,
    invoiceNumber: inv.invoiceNumber ?? '',
    patientName: patientId ? (patientName ?? '') : 'Patient record unavailable',
    pin: ph.pin,
    relationship: ph.relationship,
    caseRateCode: ph.caseRateCode,
    caseRateDescription: ph.caseRateDescription,
    hciAmount: ph.hciAmount ?? 0,
    pfAmount: ph.pfAmount ?? 0,
    amount: ph.amount ?? 0,
    servedOn: iso(ph.servedOn)!,
    status: ph.status,
    claimNumber: ph.claimNumber,
    filedAt: iso(ph.filedAt),
    paidAt: iso(ph.paidAt),
    paidAmount: ph.paidAmount,
    withheldAmount: ph.withheldAmount,
    note: ph.note,
    returnedAt: iso(ph.returnedAt),
    daysLeft: open ? daysLeftToFile(ph as Parameters<typeof daysLeftToFile>[0], filingDays, now) : null,
    fileBy: open ? new Date(new Date(w.from).getTime() + w.days * DAY).toISOString() : null,
  };
}

const patientNameCol = sql<string | null>`nullif(trim(coalesce(${patients.firstName}, '') || ' ' || coalesce(${patients.lastName}, '')), '')`;

function claimRows(tenantId: string, where: SQL, db: DbOrTx) {
  return db
    .select({ inv: invoices, patientName: patientNameCol, patientId: patients.id })
    .from(invoices)
    .leftJoin(patients, patientInTenant(tenantId, eq(patients.id, invoices.patientId)))
    .where(where);
}

const notRefunded = ne(invoices.status, 'refunded');

/** Claims still in hand (to file, returned, filed), the nearest deadline first. */
export async function listOpenClaims(tenantId: string, filingDays: number, db: DbOrTx = getDb()): Promise<{ rows: ClaimRow[]; limited: boolean }> {
  const rows = await claimRows(tenantId, and(eq(invoices.tenantId, tenantId), inArray(invoices.philhealthStatus, [...OPEN]), notRefunded)!, db)
    .orderBy(asc(invoices.philhealthServedOn), asc(invoices.id))
    .limit(OPEN_CLAIMS_LIMIT);
  const now = new Date();
  return { rows: rows.map((r) => toRow(r, filingDays, now)), limited: rows.length >= OPEN_CLAIMS_LIMIT };
}

/** Claims PhilHealth has answered (paid, part paid, denied), newest answer first, one page at a time. */
export async function listSettledClaims(
  opts: { tenantId: string; filingDays: number; result: SettledStatus | null; search: string; page: number; limit: number },
  db: DbOrTx = getDb()
): Promise<{ rows: ClaimRow[]; total: number }> {
  const where: (SQL | undefined)[] = [
    eq(invoices.tenantId, opts.tenantId),
    notRefunded,
    opts.result ? eq(invoices.philhealthStatus, opts.result) : inArray(invoices.philhealthStatus, SETTLED_STATUSES),
  ];
  const q = opts.search.trim();
  if (q) {
    const pattern = likeText(q);
    const digits = q.replace(/\D/g, '');
    const named = getDb()
      .select({ id: patients.id })
      .from(patients)
      .where(patientInTenant(opts.tenantId, or(ilike(patients.firstName, pattern), ilike(patients.lastName, pattern))));
    where.push(
      or(
        ilike(invoices.invoiceNumber, pattern),
        ilike(invoices.philhealthClaimNumber, pattern),
        ilike(invoices.philhealthCaseRateCode, pattern),
        digits.length >= 4 ? sql`replace(${invoices.philhealthPin}, '-', '') like ${'%' + digits + '%'}` : undefined,
        inArray(invoices.patientId, named)
      )
    );
  }
  const filter = and(...where)!;
  const [rows, [{ n }]] = await Promise.all([
    claimRows(opts.tenantId, filter, db)
      .orderBy(
        sql`${invoices.philhealthPaidAt} desc nulls last`,
        sql`${invoices.philhealthDeniedAt} desc nulls last`,
        desc(invoices.updatedAt),
        desc(invoices.id)
      )
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db.select({ n: count() }).from(invoices).where(filter),
  ]);
  const now = new Date();
  return { rows: rows.map((r) => toRow(r, opts.filingDays, now)), total: n };
}

/**
 * The page's three answers, from every claim: what is still to file and how close the deadline
 * is, what PhilHealth hasn't paid and for how long, and what was settled in the last 90 days.
 */
export async function philhealthInsights(tenantId: string, filingDays: number, db: DbOrTx = getDb()): Promise<PhilhealthInsights> {
  const now = new Date();
  const since = new Date(now.getTime() - 90 * DAY);
  const answeredAt = sql`coalesce(${invoices.philhealthPaidAt}, ${invoices.philhealthDeniedAt}, ${invoices.updatedAt})`;
  const received = sql`(coalesce(${invoices.philhealthPaidAmount}, 0) + coalesce(${invoices.philhealthWithheldAmount}, 0))`;
  const timed = sql`(${invoices.philhealthFiledAt} is not null and ${invoices.philhealthPaidAt} is not null)`;
  const [open, settled] = await Promise.all([
    db
      .select({
        status: invoices.philhealthStatus,
        servedOn: invoices.philhealthServedOn,
        returnedAt: invoices.philhealthReturnedAt,
        filedAt: invoices.philhealthFiledAt,
        amount: invoices.philhealthAmount,
      })
      .from(invoices)
      .where(and(eq(invoices.tenantId, tenantId), inArray(invoices.philhealthStatus, [...OPEN]), notRefunded)),
    db
      .select({
        status: invoices.philhealthStatus,
        n: count(),
        amount: sql<string>`coalesce(sum(${invoices.philhealthAmount}), 0)`,
        paid: sql<string>`coalesce(sum(${invoices.philhealthPaidAmount}), 0)`,
        withheld: sql<string>`coalesce(sum(${invoices.philhealthWithheldAmount}), 0)`,
        // Days from filing to payment, weighted by what was paid.
        weighted: sql<string>`coalesce(sum(case when ${timed} then ${received} * greatest(0, extract(epoch from (${invoices.philhealthPaidAt} - ${invoices.philhealthFiledAt})) / 86400) else 0 end), 0)`,
        weight: sql<string>`coalesce(sum(case when ${timed} then ${received} else 0 end), 0)`,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.tenantId, tenantId),
          notRefunded,
          inArray(invoices.philhealthStatus, SETTLED_STATUSES),
          sql`${answeredAt} >= ${since.toISOString()}::timestamptz`
        )
      )
      .groupBy(invoices.philhealthStatus),
  ]);

  const deadlines = new Map<DeadlineKey, { count: number; amount: number }>(DEADLINES.map((d) => [d.key, { count: 0, amount: 0 }]));
  const waits = new Map<WaitKey, { count: number; amount: number }>(WAITS.map((w) => [w.key, { count: 0, amount: 0 }]));
  const toFile = { count: 0, amount: 0, returned: 0 };
  const filed = { count: 0, amount: 0 };
  for (const ph of open) {
    const amount = Number(ph.amount) || 0;
    if (ph.status === 'filed') {
      filed.count += 1;
      filed.amount += amount;
      const days = Math.max(0, Math.floor((now.getTime() - (ph.filedAt ?? now).getTime()) / DAY));
      const w = waits.get(waitOf(days))!;
      w.count += 1;
      w.amount += amount;
    } else {
      toFile.count += 1;
      toFile.amount += amount;
      if (ph.status === 'returned') toFile.returned += 1;
      const window = { servedOn: ph.servedOn!, returnedAt: ph.returnedAt ?? undefined, status: ph.status! };
      const d = deadlines.get(deadlineOf(daysLeftToFile(window as Parameters<typeof daysLeftToFile>[0], filingDays, now)))!;
      d.count += 1;
      d.amount += amount;
    }
  }

  const s = new Map(
    settled.map((x) => [
      x.status,
      { n: x.n, amount: Number(x.amount), paid: Number(x.paid), withheld: Number(x.withheld), weighted: Number(x.weighted), weight: Number(x.weight) },
    ])
  );
  const full = s.get('paid');
  const part = s.get('part_paid');
  const denied = s.get('denied');
  const sum = (k: 'n' | 'amount' | 'paid' | 'withheld' | 'weighted' | 'weight') => (full?.[k] ?? 0) + (part?.[k] ?? 0);
  return {
    filingDays,
    toFile: { ...toFile, amount: roundMoney(toFile.amount), deadlines: DEADLINES.map((d) => ({ key: d.key, count: deadlines.get(d.key)!.count, amount: roundMoney(deadlines.get(d.key)!.amount) })) },
    filed: { ...filed, amount: roundMoney(filed.amount), waits: WAITS.map((w) => ({ key: w.key, count: waits.get(w.key)!.count, amount: roundMoney(waits.get(w.key)!.amount) })) },
    settled90: {
      paid: sum('n'),
      paidAmount: roundMoney(sum('paid') + sum('withheld')),
      withheld: roundMoney(sum('withheld')),
      daysToPay: sum('weight') > 0 ? Math.round(sum('weighted') / sum('weight')) : null,
      partPaid: part?.n ?? 0,
      shortAmount: roundMoney(Math.max(0, (part?.amount ?? 0) - (part?.paid ?? 0) - (part?.withheld ?? 0))),
      denied: denied?.n ?? 0,
      deniedAmount: roundMoney(denied?.amount ?? 0),
    },
  };
}

/** Claims for the CSV download, newest visit first. */
export async function exportClaims(tenantId: string, filingDays: number, limit = 10_000, db: DbOrTx = getDb()): Promise<ClaimRow[]> {
  const rows = await claimRows(tenantId, and(eq(invoices.tenantId, tenantId), isNotNull(invoices.philhealthStatus), notRefunded)!, db)
    .orderBy(desc(invoices.philhealthServedOn), desc(invoices.id))
    .limit(limit);
  const now = new Date();
  return rows.map((r) => toRow(r, filingDays, now));
}
