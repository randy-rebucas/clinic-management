import 'server-only';
import { createAuditLog } from '@/lib/audit';
import { batchCodeCounts, getVoucherBatch, redemptionsByMonth } from '@/lib/data/emcr-vouchers';
import { readBatchCodes } from '@/lib/emcr/activation';
import { monthKeys, toBatchRow, type VoucherBatchRow } from '@/lib/emcr/vouchers';

/** Loaders for the platform console's eMCR voucher batch pages. Every value returned is plain JSON. */

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export interface VoucherBatchDetail extends VoucherBatchRow {
  unsold: number;
  voidedAt: string | null;
  /** Codes redeemed per month (UTC) since the batch was made, at most BATCH_MONTHS, oldest first. */
  redeemedByMonth: Array<{ month: string; count: number }>;
  firstRedeemedAt: string | null;
  lastRedeemedAt: string | null;
}

const BATCH_MONTHS = 12;

/** One batch with its code counts (no codes). Null when the id is not a batch. */
export async function loadVoucherBatch(id: string): Promise<VoucherBatchDetail | null> {
  const b = await getVoucherBatch(id);
  if (!b) return null;
  const now = new Date();
  const created = new Date(b.createdAt);
  const span = (now.getUTCFullYear() - created.getUTCFullYear()) * 12 + now.getUTCMonth() - created.getUTCMonth() + 1;
  const months = monthKeys(now, Math.min(BATCH_MONTHS, Math.max(1, span)));
  const [counts, redeemed] = await Promise.all([batchCodeCounts(b.id), redemptionsByMonth({ batchId: b.id })]);
  const monthCounts = new Map(redeemed.map((m) => [m.month, m.n]));
  const firsts = redeemed.map((m) => m.first.getTime());
  const lasts = redeemed.map((m) => m.last.getTime());
  return {
    ...toBatchRow(b, counts.get('redeemed') ?? 0, counts.get('void') ?? 0),
    unsold: counts.get('unsold') ?? 0,
    voidedAt: iso(b.voidedAt),
    redeemedByMonth: months.keys.map((month) => ({ month, count: monthCounts.get(month) ?? 0 })),
    firstRedeemedAt: firsts.length ? iso(new Date(Math.min(...firsts))) : null,
    lastRedeemedAt: lasts.length ? iso(new Date(Math.max(...lasts))) : null,
  };
}

/**
 * The batch and its codes in clear, for the printable voucher sheet. Reading codes is audited,
 * the same as GET /api/platform/vouchers/[id].
 */
export async function loadVoucherSheet(
  id: string,
  adminEmail: string
): Promise<{ batch: VoucherBatchDetail; codes: { code: string; status: string }[] } | null> {
  const batch = await loadVoucherBatch(id);
  if (!batch) return null;
  const codes = await readBatchCodes(batch.id);
  await createAuditLog({
    userEmail: adminEmail,
    userRole: 'platform-admin',
    tenantId: batch.tenantId,
    action: 'print',
    resource: 'settings',
    resourceId: batch.id,
    description: `Viewed codes of eMCR voucher batch ${batch.batchNumber}`,
    metadata: { platform: true, emcrVoucherBatch: batch.id },
  });
  return { batch, codes };
}
