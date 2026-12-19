import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { isExpiryKey, type InventorySort } from '@/lib/inventory';
import { listInventoryItems, listInventoryPage, populateItems, SkuTakenError, type InventoryFilter } from '@/lib/data/inventory';
import { INVENTORY_CATEGORIES, INVENTORY_STATUSES, inventoryCreateSchema } from './schema';
import { createInventoryItem } from './_lib/create-item';

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'inventory', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const searchParams = request.nextUrl.searchParams;
    const category = searchParams.get('category');
    const status = searchParams.get('status');
    const lowStock = searchParams.get('lowStock') === 'true';
    const expiry = searchParams.get('expiry');
    const search = (searchParams.get('search') || '').trim().slice(0, 100);
    const sort = (searchParams.get('sort') || 'urgent') as InventorySort;
    const pageParam = searchParams.get('page');
    const page = Math.max(parseInt(pageParam || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '', 10) || 25, 1), 100);

    const filter: InventoryFilter = {};
    if (category && (INVENTORY_CATEGORIES as readonly string[]).includes(category)) filter.category = category;
    if (status && (INVENTORY_STATUSES as readonly string[]).includes(status)) filter.status = status;
    // "reorder" (and the older lowStock flag) = running low or already out.
    if (lowStock || status === 'reorder') filter.reorder = true;
    // Expiry buckets look at stock still on the shelf.
    if (isExpiryKey(expiry)) filter.expiry = expiry;
    if (search) filter.search = search;

    if (pageParam) {
      // Most urgent first: out of stock, expired, low (by how far under the reorder level), then the rest.
      const { rows, total } = await listInventoryPage(ctx.tenantId, filter, { sort, page, limit });
      return NextResponse.json({
        success: true,
        data: rows,
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      });
    }

    const items = await listInventoryItems(ctx.tenantId, filter);
    return NextResponse.json({ success: true, data: items });
  } catch (error) {
    console.error('Error fetching inventory:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch inventory' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'inventory', 'write');
  if (permissionCheck) return permissionCheck;

  const parsed = await parseBody(request, inventoryCreateSchema);
  if (isValidationError(parsed)) return parsed;
  const body = parsed.data;

  try {
    const created = await createInventoryItem(ctx, request, body);
    if (!created.ok) return NextResponse.json({ success: false, error: created.error }, { status: created.status });
    const [item] = await populateItems(ctx.tenantId, [created.item]);

    return NextResponse.json({ success: true, data: item }, { status: 201 });
  } catch (error: any) {
    if (error instanceof SkuTakenError) {
      return NextResponse.json(
        { success: false, error: 'An inventory item with this SKU already exists' },
        { status: 409 }
      );
    }
    console.error('Error creating inventory item:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create inventory item' },
      { status: 500 }
    );
  }
}
