import { NextRequest } from 'next/server';
import { z } from 'zod';
import { type TenantSession } from '@/lib/api/tenant-session';
import { clinicMedicineExists, createItem, itemDoc, type InventoryDoc } from '@/lib/data/inventory';
import { inventoryCreateSchema } from '../schema';
import { logInventoryChange, stockWords } from './inventory-audit';

export type InventoryCreateBody = z.infer<typeof inventoryCreateSchema>;

/**
 * Add a stock item the way /inventory/new does: the medicine link must be one of this clinic's,
 * the opening stock is the first line of the item's history, and the addition is audit-logged.
 * Used by POST /api/inventory and by a rep delivery received as a new stock item.
 * Throws SkuTakenError when another item has the SKU.
 */
export async function createInventoryItem(
  ctx: TenantSession,
  request: NextRequest,
  body: InventoryCreateBody
): Promise<{ ok: true; item: InventoryDoc } | { ok: false; status: 400; error: string }> {
  if (body.medicineId && !(await clinicMedicineExists(ctx.tenantId, body.medicineId))) {
    return { ok: false, status: 400, error: 'Invalid medicine selected. Please select a medicine from this clinic.' };
  }

  const row = await createItem(ctx.tenantId, body, ctx.session.userId);
  const item = itemDoc(row);

  await logInventoryChange(ctx, request, {
    action: 'create',
    itemId: item._id,
    description: `Added ${item.name} to inventory with ${stockWords(item.quantity, item.unit)} on hand`,
    metadata: { category: item.category, quantity: item.quantity, unit: item.unit, unitCost: item.unitCost, sku: item.sku },
  });

  return { ok: true, item };
}
