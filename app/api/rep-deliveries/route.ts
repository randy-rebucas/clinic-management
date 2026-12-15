import { NextRequest, NextResponse } from 'next/server';
import { itemSummaries, itemsNamedLike } from '@/lib/data/inventory';
import { REP_DELIVERY_STATUSES } from '@/lib/db/schema';
import { listClinicDeliveries, stockLinksFor, visitWhenById } from '@/lib/data/rep-field';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';

type Line = { productId: string; productName: string; unit: string } & Record<string, unknown>;

/**
 * GET /api/rep-deliveries
 * Samples and deliveries reps recorded for this clinic (admins). Query: status? (pending |
 * received | rejected | cancelled), page, limit (default 50, max 100). `counts` has the number in
 * each status. Each line of a pending delivery carries `remembered` (the stock item and
 * conversion this clinic used last time for that product and unit, if the item still exists)
 * and `stockMatches` (up to 5 stock items whose name contains the product's).
 */
export async function GET(request: NextRequest) {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    if (!isAdmin(ctx.session)) return refuseAccess(ctx.session, 'Admin access required', 'medical-representatives');

    const sp = request.nextUrl.searchParams;
    const page = Math.max(1, parseInt(sp.get('page') ?? '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(sp.get('limit') ?? '50', 10) || 50));

    const status = sp.get('status');
    if (status && !(REP_DELIVERY_STATUSES as readonly string[]).includes(status)) {
      return NextResponse.json({ success: false, error: 'Invalid status value.' }, { status: 400 });
    }

    // Waiting ones oldest first, so the longest-waiting is on top; the rest newest first.
    const { data: deliveries, total, counts } = await listClinicDeliveries(
      ctx.tenantId,
      (status || undefined) as (typeof REP_DELIVERY_STATUSES)[number] | undefined,
      (page - 1) * limit,
      limit
    );

    // The visit each delivery came with, as a date and time the clinic recognises.
    const visitById = await visitWhenById(deliveries.map((d) => d.visitId));

    const matchCache = new Map<string, unknown[]>();
    const stockMatches = async (name: string) => {
      const key = name.toLowerCase();
      if (!matchCache.has(key)) {
        matchCache.set(
          key,
          await itemsNamedLike(ctx.tenantId, name)
        );
      }
      return matchCache.get(key);
    };

    // What this clinic chose last time for each product and delivery unit.
    const pendingLines: Line[] = deliveries.filter((d) => d.status === 'pending').flatMap((d) => d.lines);
    const stored = pendingLines.length ? await stockLinksFor(ctx.tenantId, pendingLines.map((l) => l.productId)) : [];
    // The stock item each link points to, if it is still one of this clinic's.
    const linkedItems = await itemSummaries(ctx.tenantId, stored.map((k) => String(k.inventoryItemId)));
    const links = stored.map((k) => ({ ...k, inventoryItemId: linkedItems.get(String(k.inventoryItemId).toLowerCase()) ?? null }));
    const linkFor = (l: { productId: unknown; unit: string }) => {
      const link = links.find((k) => String(k.productId) === String(l.productId) && k.deliveryUnit === l.unit.toLowerCase());
      return link?.inventoryItemId ? { item: link.inventoryItemId, unitsPerPack: link.unitsPerPack } : null;
    };

    const data = await Promise.all(
      deliveries.map(async (d) => ({
        ...d,
        visit: visitById.get(String(d.visitId)) ?? null,
        lines:
          d.status === 'pending'
            ? await Promise.all((d.lines as Line[]).map(async (l) => ({ ...l, remembered: linkFor(l), stockMatches: await stockMatches(l.productName) })))
            : d.lines,
      }))
    );

    return NextResponse.json({
      success: true,
      data,
      counts: Object.fromEntries(REP_DELIVERY_STATUSES.map((s) => [s, counts[s] ?? 0])),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('Get clinic rep deliveries error:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch rep deliveries' }, { status: 500 });
  }
}
