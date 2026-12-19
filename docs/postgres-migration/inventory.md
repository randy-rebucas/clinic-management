# Inventory domain notes

Schema: `lib/db/schema/inventory.ts`. `billing.ts` imports `services` and `VAT_CLASSES` from here; this file never imports billing.

Stock quantities (`quantity`, `reorderLevel`, `reorderQuantity`, movement `change` / `quantityAfter`) are `numeric(12,3)`, not integer: the stock dialogs (`components/inventory/StockDialogs.tsx`) accept `step="any"` decimals such as 2.5 ml. Costs are `numeric(12,2)`.

## InventoryItem (models/Inventory.ts) → `inventory_items`

**Structure:**
- The table is named after the Mongoose model name `InventoryItem` (collection `inventoryitems`).
- All fields are flat. `expiryAlertsSent` (`[Number]`, default undefined) becomes an `integer[]`.
- `tenant_id` is nullable, because the Mongoose field is optional. NOT NULL candidate.
- `uniq_tenant_sku` becomes a partial unique index `WHERE sku is not null and sku > ''`, matching `{ sku: { $type: 'string', $gt: '' } }`.
- The text index on `name` is dropped. `// search: pg_trgm on name`.
- `lastRestockedBy` becomes `last_restocked_by_id`.

**Behavior to port (9 hooks). Move all of this into `lib/data/inventory.ts`. Every write path (insert, update by id, bulk update, `$inc` restock in `lib/inventory-stock.ts`) must go through it:**
1. **`pre('validate')`:** a blank or whitespace `sku` becomes `undefined`. The data layer stores `null`. Without this, two blank SKUs would collide only if `''` were stored, and the partial index excludes `''` anyway.
2. **`pre('save')`:** remember the previous `status`, or `null` for a new doc, then set `status = computeInventoryStatus(doc)`. The status rules, in order:
   - `expired` if `expiryDate < now`
   - `out-of-stock` if `quantity <= 0`
   - `low-stock` if `quantity <= (reorderLevel ?? 10)`
   - otherwise `in-stock`
   `computeInventoryStatus` is exported from the model file and must move to `lib/inventory.ts` or `lib/data`.
3. **`post('save')`:** `alertOnTransition(id, tenantId, prevStatus, newStatus)`. It fires only when the new status is one of `low-stock`, `out-of-stock` or `expired` and differs from the previous one. It calls `sendLowStockAlert({ inventoryId, tenantId, alertType, sendEmail: true, sendNotification: true })` from `lib/automations/inventory-alerts` as a fire-and-forget dynamic import, and errors are only logged.
4–6. **`pre('findOneAndUpdate' | 'updateOne' (query) | 'updateMany')` (`captureBeforeUpdate`):**
   - In both the top-level update and `$set`, a blank `sku` is deleted and turned into `$unset: { sku: 1 }`.
   - It then snapshots `_id, status, tenantId` of the matching docs: one doc for findOneAndUpdate/updateOne, all of them for updateMany.
7–9. **`post(...)` (`recomputeAfterUpdate`):**
   - Re-reads `quantity, reorderLevel, expiryDate, status, tenantId` for the snapshotted ids.
   - Recomputes the status. When it changed, writes it straight to the collection, which bypasses the hooks.
   - For findOneAndUpdate, patches `status` on the returned document.
   - Calls `alertOnTransition` with the previous status from the snapshot.

   **Postgres port:** do the update and the status recompute in one statement or transaction, e.g. `UPDATE … SET …, status = CASE … END RETURNING id, tenant_id, status, (old status from a CTE)`, then send the alerts after commit. A `CASE` in SQL, or a generated column, could compute the status except for `expired`, which depends on `now()`. Keep `status` stored as today, because the daily job and queries filter on it. The expiry transition happens over time, so it still needs the existing cron to flip items to `expired`.
- trim on `name`, `sku`, `unit`, `supplier` and `location`.
- `min: 0` on `quantity`, `reorderLevel`, `reorderQuantity` and `unitCost` is app-side for now. A `CHECK (quantity >= 0)` would be a cheap DB guard (`lib/inventory-stock.ts` already guards with `quantity: { $gte: -delta }`). Suggested for Phase 3, not added.

**Data copy:**
- Rows may have `sku: ''`. Copy them as `null`.
- `status` must be one of the 4 enum values. Recomputing it on copy is safest.
- `expiryAlertsSent` may hold non-integer values. Check before casting to `int[]`.

## InventoryMovement (models/InventoryMovement.ts) → `inventory_movements`

**Structure:**
- Flat, append-only, with `created_at` only (`timestamps: { updatedAt: false }`).
- `item` becomes `item_id`, with an FK to `inventory_items` **`ON DELETE CASCADE`**. Today `app/api/inventory/[id]` DELETE removes the item and leaves its movements orphaned, and nothing reads them afterwards. Cascade keeps the FK valid. If the ledger must outlive the item (audit), make it `ON DELETE SET NULL` with a nullable `item_id` instead. **Open question.**
- `prescription` becomes `prescription_id` (`// FK→prescriptions`). `performedBy` becomes `performed_by_id`.
- `reasonCode` enum values are copied from `ADJUST_REASONS` in `lib/inventory.ts` (`ADJUST_REASON_VALUES`). Keep the two in sync.

**Behavior to port:** trim on `reason`, `supplier` and `reference`. `reason` has a maxlength of 2000. `unitCost` must be at least 0.

**Data copy:**
- **Orphan movements** (item deleted) will fail the FK. The copy step should list them, then drop or park them.
- `tenantId` is required, so every row should have it.

## Medicine (models/Medicine.ts) → `medicines`

**Structure:**
- `brandNames`, `indications`, `contraindications` and `sideEffects` become `text[]`.
- `dosageRanges[]` (`_id: false`) becomes jsonb `IDosageRange[]`. `lib/dosage-calculator.ts` reads it whole, and nothing queries inside it.
- `tenant_id` is nullable because the field is optional, so there may be global catalog rows. NOT NULL candidate only if prod has none.
- The text index on `name, genericName, brandNames` is dropped. `// search: pg_trgm on name, generic_name, brand_names`. Searching `brand_names` needs `array_to_string` in the trigram expression.

**Behavior to port:** none. There are no hooks.

**Data copy:** none expected. `form` and `route` are enum-checked, so legacy free-text values would be rejected. List any rejects.

## Service (models/Service.ts) → `services`

**Structure:**
- Flat. `unitPrice` is `numeric(12,2)`. `duration` (minutes) is an integer.
- `{ tenantId, code }` was unique and sparse. It becomes `UNIQUE NULLS NOT DISTINCT (tenant_id, code)`, so tenant-less rows can't share a code (same as Mongo, which treated a missing tenant as null).
- The text index on `name, description` is dropped. `// search: pg_trgm on name, description`.
- `tenant_id` is nullable because the field is optional. NOT NULL candidate.

**Behavior to port:** trim on `code`, `name`, `description`, `type` and `unit`. `unitPrice` and `duration` must be at least 0. Custom required messages: "Service code is required", "Service name is required", "Unit price is required".

**Data copy:** `duration` may be fractional. Round it or reject it.

## Product (models/Product.ts) → `products`

**Structure:**
- `packSize` (`{ count, unit }`) becomes jsonb.
- `specifications` becomes `text[] NOT NULL DEFAULT '{}'`.
- `userId` is an FK to `users`. `medicalRepresentativeId` is `// FK→medical_representatives`.
- `tenant_id` is nullable because the field is optional, so a rep's catalog may not be tied to a clinic.
- The text index on `name, manufacturer, description` is dropped. `// search: pg_trgm on name, manufacturer, description`.

**Behavior to port:** trim on `packSize.unit`, and `packSize.count` must be at least 1. Clear `expiryAlertSentAt` when `expiryDate` changes (the comment says so; check where this is done).

**Data copy:** `expiryDate`, `manufacturer`, `description` and `packaging` are NOT NULL. Old rep products may lack them, so check prod before copying.
