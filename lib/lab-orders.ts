import { orderTests } from '@/lib/data/lab-results';

/** One test of a lab order, as printed on the order's request form. */
export interface OrderTestLine {
  _id: string;
  requestCode?: string;
  status?: string;
  request?: { testType?: string; testCode?: string; description?: string; urgency?: string };
}

/**
 * True for a test placed as part of a multi-test order (request code LAB-000123-2 under order
 * LAB-000123). Tests grouped afterwards by scripts/migrate-lab-order-codes.ts keep their own codes
 * (LAB-000004, LAB-000005…) and were printed and sealed one by one, so they stay single-test forms.
 */
export function placedAsOrder(lab: { orderCode?: string | null; requestCode?: string | null }): boolean {
  return Boolean(lab.orderCode && lab.requestCode && lab.requestCode.startsWith(`${lab.orderCode}-`));
}

/**
 * The tests still live (not cancelled) on a lab's order, sorted by request code
 * (LAB-000123-1, -2…). Empty unless the lab was placed as part of a multi-test order, so
 * single-test and migrated forms print and seal exactly as before.
 */
export async function liveOrderTests(
  lab: { orderCode?: string | null; requestCode?: string | null; tenantId?: unknown },
  tenantId?: string | null
): Promise<OrderTestLine[]> {
  if (!placedAsOrder(lab)) return [];
  const tid = tenantId ?? (lab.tenantId ? String(lab.tenantId) : null);
  const tests = await orderTests(tid ? tid.toLowerCase() : null, lab.orderCode!);
  if (tests.length < 2) return [];
  return tests
    .filter((t) => t.status !== 'cancelled')
    .map((t) => ({
      _id: t._id,
      requestCode: t.requestCode,
      status: t.status,
      request: Object.fromEntries(
        (['testType', 'testCode', 'description', 'urgency'] as const).filter((k) => t.request?.[k] !== undefined).map((k) => [k, t.request[k]])
      ),
    }));
}
