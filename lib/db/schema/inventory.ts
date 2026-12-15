import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { idPk, idRef } from '../ids';
import { timestamps } from './core';
import { tenants, users } from './tenancy';
import type { IDosageRange } from '@/lib/domain/Medicine';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { prescriptions } from './clinical';
import { medicalRepresentatives } from './reps';

/**
 * Inventory domain: medicines, services (the billing catalog), products (rep catalog),
 * inventory items and their stock ledger. Notes: docs/postgres-migration/inventory.md.
 * billing.ts imports from this file; this file must never import billing.ts.
 */

/** Stock quantities are decimal (the stock dialogs use step="any", e.g. 2.5 ml). */
const qty = (name: string) => numeric(name, { precision: 12, scale: 3, mode: 'number' });
const money = (name: string) => numeric(name, { precision: 12, scale: 2, mode: 'number' });

// ---------------------------------------------------------------------------------------------
// medicines (models/Medicine.ts)
// dosageRanges[] is read whole (lib/dosage-calculator.ts) -> jsonb.
// tenant_id is nullable: the Mongoose field is optional (catalog rows may be shared).
// ---------------------------------------------------------------------------------------------

export const MEDICINE_FORMS = ['tablet', 'capsule', 'syrup', 'injection', 'cream', 'drops', 'inhaler', 'other'] as const;
export const MEDICINE_ROUTES = ['oral', 'iv', 'im', 'topical', 'inhalation', 'ophthalmic', 'otic', 'other'] as const;

export const medicines = pgTable(
  'medicines',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    name: text('name').notNull(),
    genericName: text('generic_name'),
    brandNames: text('brand_names').array(),
    form: text('form', { enum: MEDICINE_FORMS }).notNull(),
    strength: text('strength').notNull(),
    unit: text('unit').notNull(),
    route: text('route', { enum: MEDICINE_ROUTES }).notNull(),
    category: text('category').notNull(),
    indications: text('indications').array(),
    contraindications: text('contraindications').array(),
    sideEffects: text('side_effects').array(),
    dosageRanges: jsonb('dosage_ranges').$type<IDosageRange[]>(),
    standardDosage: text('standard_dosage'),
    standardFrequency: text('standard_frequency'),
    duration: text('duration'),
    requiresPrescription: boolean('requires_prescription').notNull().default(true),
    controlledSubstance: boolean('controlled_substance').default(false),
    schedule: text('schedule'),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    // search: pg_trgm on name, generic_name, brand_names (Mongo text index, tenant-prefixed)
    index('medicines_name_idx').on(t.name),
    index('medicines_category_idx').on(t.category),
    index('medicines_tenant_category_active_idx').on(t.tenantId, t.category, t.active),
    index('medicines_tenant_active_idx').on(t.tenantId, t.active),
    index('medicines_tenant_requires_prescription_active_idx').on(t.tenantId, t.requiresPrescription, t.active),
    index('medicines_tenant_controlled_substance_idx').on(t.tenantId, t.controlledSubstance),
    check('medicines_form_chk', sql`${t.form} in ('tablet', 'capsule', 'syrup', 'injection', 'cream', 'drops', 'inhaler', 'other')`),
    check('medicines_route_chk', sql`${t.route} in ('oral', 'iv', 'im', 'topical', 'inhalation', 'ophthalmic', 'otic', 'other')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// services (models/Service.ts) — the clinic's billing catalog; invoice_items.service_id points here.
// tenant_id is nullable: the Mongoose field is optional.
// ---------------------------------------------------------------------------------------------

export const SERVICE_CATEGORIES = ['consultation', 'procedure', 'laboratory', 'imaging', 'medication', 'other'] as const;
export const VAT_CLASSES = ['vatable', 'exempt', 'zero_rated'] as const;

export const services = pgTable(
  'services',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    code: text('code').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    category: text('category', { enum: SERVICE_CATEGORIES }).notNull(),
    type: text('type'),
    unitPrice: money('unit_price').notNull(),
    unit: text('unit').default('per service'),
    duration: integer('duration'), // minutes
    requiresDoctor: boolean('requires_doctor').default(false),
    vatClass: text('vat_class', { enum: VAT_CLASSES }).default('vatable'),
    active: boolean('active').notNull().default(true),
    notes: text('notes'),
    ...timestamps,
  },
  (t) => [
    // search: pg_trgm on name, description (Mongo text index, tenant-prefixed)
    // Mongo: { tenantId, code } unique sparse. code is always set; tenant-less rows share null.
    unique('services_tenant_code_uq').on(t.tenantId, t.code).nullsNotDistinct(),
    index('services_code_idx').on(t.code),
    index('services_name_idx').on(t.name),
    index('services_category_idx').on(t.category),
    index('services_active_idx').on(t.active),
    index('services_tenant_category_active_idx').on(t.tenantId, t.category, t.active),
    index('services_tenant_active_idx').on(t.tenantId, t.active),
    index('services_tenant_requires_doctor_active_idx').on(t.tenantId, t.requiresDoctor, t.active),
    check('services_category_chk', sql`${t.category} in ('consultation', 'procedure', 'laboratory', 'imaging', 'medication', 'other')`),
    check('services_vat_class_chk', sql`${t.vatClass} in ('vatable', 'exempt', 'zero_rated')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// products (models/Product.ts) — a medical rep's product catalog.
// packSize is read whole -> jsonb. tenant_id is nullable (optional in Mongoose; reps are cross-tenant).
// ---------------------------------------------------------------------------------------------

export const products = pgTable(
  'products',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id),
    medicalRepresentativeId: idRef('medical_representative_id').references((): AnyPgColumn => medicalRepresentatives.id),
    name: text('name').notNull(),
    category: text('category').notNull(),
    manufacturer: text('manufacturer').notNull(),
    description: text('description').notNull(),
    dosage: text('dosage'),
    strength: text('strength'),
    packaging: text('packaging').notNull(),
    packSize: jsonb('pack_size').$type<{ count: number; unit: string }>(),
    expiryDate: timestamp('expiry_date', { withTimezone: true }).notNull(),
    status: text('status', { enum: ['active', 'discontinued', 'inactive'] }).notNull().default('active'),
    specifications: text('specifications').array().notNull().default(sql`'{}'::text[]`),
    expiryAlertSentAt: timestamp('expiry_alert_sent_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    // search: pg_trgm on name, manufacturer, description (Mongo text index, tenant-prefixed)
    index('products_user_idx').on(t.userId),
    index('products_medical_representative_idx').on(t.medicalRepresentativeId),
    index('products_name_idx').on(t.name),
    index('products_category_idx').on(t.category),
    index('products_status_idx').on(t.status),
    index('products_tenant_user_status_idx').on(t.tenantId, t.userId, t.status),
    index('products_tenant_category_status_idx').on(t.tenantId, t.category, t.status),
    check('products_status_chk', sql`${t.status} in ('active', 'discontinued', 'inactive')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// inventory_items (models/Inventory.ts, Mongoose model name InventoryItem)
// The 9 save/query hooks (status recompute, blank-sku cleanup, alerts) move to lib/data/inventory.ts.
// tenant_id is nullable: the Mongoose field is optional.
// ---------------------------------------------------------------------------------------------

export const INVENTORY_STATUSES = ['in-stock', 'low-stock', 'out-of-stock', 'expired'] as const;

export const inventoryItems = pgTable(
  'inventory_items',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    medicineId: idRef('medicine_id').references(() => medicines.id),
    name: text('name').notNull(),
    category: text('category', { enum: ['medicine', 'supply', 'equipment', 'other'] }).notNull(),
    sku: text('sku'),
    quantity: qty('quantity').notNull().default(0),
    unit: text('unit').default('pieces'),
    reorderLevel: qty('reorder_level').default(10),
    reorderQuantity: qty('reorder_quantity').default(50),
    unitCost: money('unit_cost').default(0),
    supplier: text('supplier'),
    expiryDate: timestamp('expiry_date', { withTimezone: true }),
    expiryAlertsSent: integer('expiry_alerts_sent').array(), // days thresholds already alerted
    expiryAlertsFor: timestamp('expiry_alerts_for', { withTimezone: true }),
    stockAlertStatus: text('stock_alert_status'),
    location: text('location'),
    notes: text('notes'),
    lastRestocked: timestamp('last_restocked', { withTimezone: true }),
    lastRestockedById: idRef('last_restocked_by_id').references(() => users.id),
    status: text('status', { enum: INVENTORY_STATUSES }).notNull().default('in-stock'),
    ...timestamps,
  },
  (t) => [
    // search: pg_trgm on name (Mongo text index, tenant-prefixed)
    index('inventory_items_name_idx').on(t.name),
    index('inventory_items_category_idx').on(t.category),
    index('inventory_items_tenant_category_status_idx').on(t.tenantId, t.category, t.status),
    index('inventory_items_tenant_expiry_date_idx').on(t.tenantId, t.expiryDate),
    index('inventory_items_tenant_medicine_status_idx').on(t.tenantId, t.medicineId, t.status),
    index('inventory_items_tenant_last_restocked_by_idx').on(t.tenantId, t.lastRestockedById),
    index('inventory_items_tenant_status_expiry_date_idx').on(t.tenantId, t.status, t.expiryDate),
    // Mongo uniq_tenant_sku: partial on sku being a non-empty string.
    uniqueIndex('inventory_items_tenant_sku_uq').on(t.tenantId, t.sku).where(sql`${t.sku} is not null and ${t.sku} > ''`),
    check('inventory_items_category_chk', sql`${t.category} in ('medicine', 'supply', 'equipment', 'other')`),
    check('inventory_items_status_chk', sql`${t.status} in ('in-stock', 'low-stock', 'out-of-stock', 'expired')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// inventory_movements (models/InventoryMovement.ts) — the stock ledger. Append-only, createdAt only.
// item_id cascades: deleting an item (app/api/inventory/[id] DELETE) left its ledger orphaned in Mongo.
// ---------------------------------------------------------------------------------------------

export const MOVEMENT_TYPES = ['opening', 'restock', 'adjustment', 'count', 'dispense', 'dispense-reversal'] as const;
/** Mirrors ADJUST_REASONS in lib/inventory.ts. */
export const ADJUST_REASON_VALUES = ['used', 'damaged', 'expired', 'returned', 'found', 'other'] as const;

export const inventoryMovements = pgTable(
  'inventory_movements',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    itemId: idRef('item_id') // Mongoose field: item
      .notNull()
      .references(() => inventoryItems.id, { onDelete: 'cascade' }),
    type: text('type', { enum: MOVEMENT_TYPES }).notNull(),
    change: qty('change').notNull(),
    quantityAfter: qty('quantity_after').notNull(),
    reasonCode: text('reason_code', { enum: ADJUST_REASON_VALUES }),
    reason: text('reason'),
    unitCost: money('unit_cost'),
    supplier: text('supplier'),
    reference: text('reference'),
    batchExpiry: timestamp('batch_expiry', { withTimezone: true }),
    prescriptionId: idRef('prescription_id').references((): AnyPgColumn => prescriptions.id), // Mongoose field: prescription
    prescriptionCode: text('prescription_code'),
    performedById: idRef('performed_by_id').references(() => users.id), // Mongoose field: performedBy
    performedByName: text('performed_by_name'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('inventory_movements_tenant_item_created_idx').on(t.tenantId, t.itemId, t.createdAt.desc()),
    index('inventory_movements_tenant_type_created_idx').on(t.tenantId, t.type, t.createdAt.desc()),
    index('inventory_movements_item_idx').on(t.itemId),
    index('inventory_movements_prescription_idx').on(t.prescriptionId),
    check(
      'inventory_movements_type_chk',
      sql`${t.type} in ('opening', 'restock', 'adjustment', 'count', 'dispense', 'dispense-reversal')`
    ),
    check(
      'inventory_movements_reason_code_chk',
      sql`${t.reasonCode} in ('used', 'damaged', 'expired', 'returned', 'found', 'other')`
    ),
  ]
);
