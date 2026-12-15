import 'server-only';
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { counters, invoices } from '@/lib/db/schema';
import { formatSerial, type BirSettings } from '@/lib/bir';

export const COUNTER_KEY = 'bir-sales-invoice';

/**
 * One sequence per serial prefix, so a range registered under a new prefix can start at 1. No
 * prefix keeps the original key, which was once shared by every prefix: it is never behind them.
 */
export function counterKeyFor(prefix: string) {
  const p = prefix.trim();
  return p ? `${COUNTER_KEY}:${p}` : COUNTER_KEY;
}

/** The highest number printed so far under each prefix ('' for none), from the invoices themselves. */
export async function highestIssuedByPrefix(tenantId: string, prefix?: string, db: DbOrTx = getDb()): Promise<Map<string, number>> {
  const serial = invoices.birSerialNo;
  const only =
    prefix === undefined
      ? sql`${serial} ~ '^(.+-)?[0-9]+$'`
      : prefix
        ? sql`starts_with(${serial}, ${prefix + '-'}) and substr(${serial}, ${prefix.length + 2}) ~ '^[0-9]+$'`
        : sql`${serial} ~ '^[0-9]+$'`;
  const rows = await db
    .select({
      prefix: sql<string>`coalesce(substring(${serial} from '^(.+)-[0-9]+$'), '')`,
      max: sql<string>`max(substring(${serial} from '([0-9]+)$')::numeric)`,
    })
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), isNotNull(serial), only))
    .groupBy(sql`1`);
  return new Map(rows.map((r) => [r.prefix, Number(r.max) || 0]));
}

/** This clinic's BIR counters (every prefix's), for the settings page. */
export async function birCounters(tenantId: string, db: DbOrTx = getDb()): Promise<{ key: string; seq: number }[]> {
  const rows = await db
    .select({ key: counters.key, seq: counters.seq })
    .from(counters)
    .where(and(eq(counters.tenantId, tenantId), sql`(${counters.key} = ${COUNTER_KEY} or starts_with(${counters.key}, ${COUNTER_KEY + ':'}))`));
  return rows.map((r) => ({ key: r.key, seq: Number(r.seq) || 0 }));
}

/** The last serial this clinic issued. */
export async function lastIssuedSerial(tenantId: string, db: DbOrTx = getDb()): Promise<{ serialNo: string; issuedAt: Date | null } | null> {
  const [row] = await db
    .select({ serialNo: invoices.birSerialNo, issuedAt: invoices.birIssuedAt })
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), isNotNull(invoices.birSerialNo)))
    .orderBy(sql`${invoices.birIssuedAt} desc nulls last`, desc(invoices.id))
    .limit(1);
  return row?.serialNo ? { serialNo: row.serialNo, issuedAt: row.issuedAt } : null;
}

export type IssueResult = { ok: true; serialNo: string; issuedAt: Date; fresh: boolean } | { ok: false; status: number; error: string };

/**
 * Give an invoice its BIR sales invoice serial, once. Serials come from the clinic's registered
 * range in order with no gaps. One transaction holds the invoice row (two prints of it at the
 * same moment get the same serial) and then the prefix's counter row (two invoices at once each
 * get their own number); nothing is drawn when the range is used up.
 */
export async function issueBirSerial(
  opts: { tenantId: string; invoiceId: string; userId: string; bir: BirSettings },
  db: DbOrTx = getDb()
): Promise<IssueResult> {
  const id = String(opts.invoiceId).toLowerCase();
  if (!isHexId(id)) return { ok: false, status: 404, error: 'Invoice not found' };
  const tenantId = opts.tenantId;

  return db.transaction(async (tx) => {
    const [held] = await tx
      .select({ serialNo: invoices.birSerialNo, issuedAt: invoices.birIssuedAt })
      .from(invoices)
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, id)))
      .for('update');
    const now = new Date();
    if (!held) return { ok: false as const, status: 404, error: 'Invoice not found' };
    if (held.serialNo) return { ok: true as const, serialNo: held.serialNo, issuedAt: held.issuedAt ?? now, fresh: false };

    const prefix = opts.bir.serialPrefix.trim();
    const key = counterKeyFor(prefix);
    const where = and(eq(counters.tenantId, tenantId), eq(counters.key, key));
    let [counter] = await tx.select({ seq: counters.seq }).from(counters).where(where).for('update');
    if (!counter) {
      // A prefix's own counter starts past anything already printed under it (from the shared sequence).
      const printed = prefix ? ((await highestIssuedByPrefix(tenantId, prefix, tx)).get(prefix) ?? 0) : 0;
      await tx.insert(counters).values({ id: newId(), tenantId, key, seq: printed }).onConflictDoNothing();
      [counter] = await tx.select({ seq: counters.seq }).from(counters).where(where).for('update');
    }
    // A newly registered range starts where BIR says, even if the counter is behind it.
    const seq = Math.max(Number(counter.seq) || 0, opts.bir.serialStart - 1) + 1;
    const end = opts.bir.serialEnd;
    if (end && seq > end) {
      return {
        ok: false as const,
        status: 409,
        error: `The registered serial range ends at ${formatSerial(opts.bir.serialPrefix, end)} and is used up. Register a new range with BIR, then enter it in Settings.`,
      };
    }
    await tx.update(counters).set({ seq, updatedAt: now }).where(where);
    const serialNo = formatSerial(prefix, seq);
    await tx
      .update(invoices)
      .set({ birSerialNo: serialNo, birIssuedAt: now, birIssuedById: isHexId(String(opts.userId).toLowerCase()) ? String(opts.userId).toLowerCase() : null, birLockAt: null, updatedAt: now })
      .where(eq(invoices.id, id));
    return { ok: true as const, serialNo, issuedAt: now, fresh: true };
  });
}
