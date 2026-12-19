import { NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { EXPIRY } from '@/lib/inventory';
import { inventoryInsights } from '@/lib/data/inventory';

/**
 * GET /api/inventory/insights
 * Items by status with the stock value at cost, the items furthest under their reorder level,
 * and stock on the shelf by how soon it expires. Aggregations only.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'inventory', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const { statusRows, reorder, expiryRows } = await inventoryInsights(tenantId);

    const round = (v: number) => Math.round(v * 100) / 100;
    const byExpiry = new Map(expiryRows.map((r) => [r.key, r]));

    return NextResponse.json({
      success: true,
      data: {
        status: Object.fromEntries(statusRows.map((r) => [r.status || 'in-stock', r.n])),
        items: statusRows.reduce((s, r) => s + r.n, 0),
        value: round(statusRows.reduce((s, r) => s + (r.value || 0), 0)),
        reorder,
        expiry: EXPIRY.map((e) => ({ key: e.key, count: byExpiry.get(e.key)?.n ?? 0, value: round(byExpiry.get(e.key)?.value ?? 0) })),
      },
    });
  } catch (error) {
    console.error('Error building inventory insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load stock figures' }, { status: 500 });
  }
}
