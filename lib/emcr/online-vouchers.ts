import 'server-only';
import { monthKeys, VOUCHER_MONTHS } from '@/lib/emcr/vouchers';
import {
  listOnlinePurchases,
  onlineCodesRedeemed,
  onlineVoucherSalesByMonth,
  onlineVoucherTotals,
  pendingPurchasesSince,
} from '@/lib/data/voucher-purchases';

/**
 * Loaders for the platform console's online eMCR vouchers (bought at /voucher through PayMongo).
 * Codes stay encrypted here: revealing one is its own audited call. Every value is plain JSON.
 */

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
const DAY_MS = 86_400_000;

export type OnlineStatus = 'pending' | 'unused' | 'redeemed';

export interface OnlinePurchaseRow {
  id: string;
  email: string;
  amount: number;
  paidAmount: number | null;
  status: OnlineStatus;
  paymentId: string | null;
  createdAt: string;
  paidAt: string | null;
  emailedAt: string | null;
  last4: string | null;
  redeemedAt: string | null;
  /** Phone of the eMCR account that redeemed it, for the account lookup. */
  redeemedByPhone: string | null;
}

export interface OnlineVoucherSummary {
  revenue: number;
  sold: number;
  redeemed: number;
  unused: number;
  /** Checkouts started in the last 7 days and not paid (abandoned or in progress). */
  pendingRecent: number;
  byMonth: Array<{ month: string; revenue: number; sold: number }>;
}

/** Totals and per-month sales, for the Vouchers overview and the online page. */
export async function loadOnlineVoucherSummary(now = new Date()): Promise<OnlineVoucherSummary> {
  const months = monthKeys(now, VOUCHER_MONTHS);
  const [totals, byMonth, redeemed, pendingRecent] = await Promise.all([
    onlineVoucherTotals(),
    onlineVoucherSalesByMonth(months.from),
    onlineCodesRedeemed(),
    pendingPurchasesSince(new Date(now.getTime() - 7 * DAY_MS)),
  ]);
  const month = new Map(byMonth.map((m) => [m.month, m]));
  return {
    revenue: totals.revenue,
    sold: totals.sold,
    redeemed,
    unused: Math.max(0, totals.sold - redeemed),
    pendingRecent,
    byMonth: months.keys.map((key) => ({ month: key, revenue: month.get(key)?.revenue ?? 0, sold: month.get(key)?.sold ?? 0 })),
  };
}

export const ONLINE_LIST_LIMIT = 200;

/**
 * The newest purchases, filtered. `q` matches the buyer's email (start of it), a PayMongo
 * payment id, or a code's last 4 characters.
 */
export async function loadOnlinePurchases(opts: { q?: string; status?: OnlineStatus | '' } = {}): Promise<OnlinePurchaseRow[]> {
  const rows = await listOnlinePurchases({ q: opts.q, status: opts.status, limit: ONLINE_LIST_LIMIT });
  return rows.map((p) => ({
    id: p.id,
    email: p.email,
    amount: p.amount,
    paidAmount: p.paidAmount ?? null,
    status: p.status !== 'paid' ? 'pending' : p.codeStatus === 'redeemed' ? 'redeemed' : 'unused',
    paymentId: p.paymentId ?? null,
    createdAt: iso(p.createdAt)!,
    paidAt: iso(p.paidAt),
    emailedAt: iso(p.emailedAt),
    last4: p.last4 ?? null,
    redeemedAt: iso(p.redeemedAt),
    redeemedByPhone: p.redeemedByPhone ?? null,
  }));
}
