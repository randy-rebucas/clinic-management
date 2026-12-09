import { inventoryItems, inventoryMovements, medicines, products, services } from '../../../lib/db/schema';
import {
  date, docId, int, intArray, jsonOrNull, num, oid, stamps, str, strArray, type Doc, type Transform,
} from '../lib';

/** Transforms for docs/postgres-migration/inventory.md. */

const boolOr = (v: unknown, dflt: boolean): boolean => (typeof v === 'boolean' ? v : dflt);

const INVENTORY_STATUS = new Set(['in-stock', 'low-stock', 'out-of-stock', 'expired']);

/** computeInventoryStatus from models/Inventory.ts, used only when the stored status is missing or invalid. */
function inventoryStatus(d: Doc): string {
  const stored = str(d.status);
  if (stored && INVENTORY_STATUS.has(stored)) return stored;
  const expiry = date(d.expiryDate);
  if (expiry && expiry.getTime() < Date.now()) return 'expired';
  const quantity = num(d.quantity) ?? 0;
  if (quantity <= 0) return 'out-of-stock';
  if (quantity <= (num(d.reorderLevel) ?? 10)) return 'low-stock';
  return 'in-stock';
}

export const medicineTransform: Transform = {
  collection: 'medicines',
  tables: [medicines],
  map(d) {
    return [[medicines, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      name: str(d.name),
      genericName: str(d.genericName),
      brandNames: strArray(d.brandNames),
      form: str(d.form),
      strength: str(d.strength),
      unit: str(d.unit),
      route: str(d.route),
      category: str(d.category),
      indications: strArray(d.indications),
      contraindications: strArray(d.contraindications),
      sideEffects: strArray(d.sideEffects),
      dosageRanges: jsonOrNull(d.dosageRanges),
      standardDosage: str(d.standardDosage),
      standardFrequency: str(d.standardFrequency),
      duration: str(d.duration),
      requiresPrescription: boolOr(d.requiresPrescription, true),
      controlledSubstance: boolOr(d.controlledSubstance, false),
      schedule: str(d.schedule),
      active: boolOr(d.active, true),
      ...stamps(d),
    }]];
  },
};

export const serviceTransform: Transform = {
  collection: 'services',
  tables: [services],
  map(d) {
    return [[services, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      code: str(d.code),
      name: str(d.name),
      description: str(d.description),
      category: str(d.category),
      type: str(d.type),
      unitPrice: num(d.unitPrice),
      unit: str(d.unit) ?? 'per service',
      duration: int(d.duration), // minutes; a fractional value is rounded
      requiresDoctor: boolOr(d.requiresDoctor, false),
      vatClass: str(d.vatClass) ?? 'vatable',
      active: boolOr(d.active, true),
      notes: str(d.notes),
      ...stamps(d),
    }]];
  },
};

export const productTransform: Transform = {
  collection: 'products',
  tables: [products],
  map(d) {
    return [[products, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      userId: oid(d.userId),
      medicalRepresentativeId: oid(d.medicalRepresentativeId),
      name: str(d.name),
      category: str(d.category),
      manufacturer: str(d.manufacturer),
      description: str(d.description),
      dosage: str(d.dosage),
      strength: str(d.strength),
      packaging: str(d.packaging),
      packSize: jsonOrNull(d.packSize),
      expiryDate: date(d.expiryDate),
      status: str(d.status) ?? 'active',
      specifications: strArray(d.specifications) ?? [],
      expiryAlertSentAt: date(d.expiryAlertSentAt),
      ...stamps(d),
    }]];
  },
};

export const inventoryItemTransform: Transform = {
  collection: 'inventoryitems',
  tables: [inventoryItems],
  map(d) {
    const sku = str(d.sku);
    return [[inventoryItems, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      medicineId: oid(d.medicineId),
      name: str(d.name),
      category: str(d.category),
      sku: sku?.trim() ? sku : null, // blank or whitespace SKU -> null (the model's pre-validate hook)
      quantity: num(d.quantity) ?? 0,
      unit: str(d.unit) ?? 'pieces',
      reorderLevel: num(d.reorderLevel) ?? 10,
      reorderQuantity: num(d.reorderQuantity) ?? 50,
      unitCost: num(d.unitCost) ?? 0,
      supplier: str(d.supplier),
      expiryDate: date(d.expiryDate),
      expiryAlertsSent: intArray(d.expiryAlertsSent),
      expiryAlertsFor: date(d.expiryAlertsFor),
      stockAlertStatus: str(d.stockAlertStatus),
      location: str(d.location),
      notes: str(d.notes),
      lastRestocked: date(d.lastRestocked),
      lastRestockedById: oid(d.lastRestockedBy),
      status: inventoryStatus(d),
      ...stamps(d),
    }]];
  },
};

export const inventoryMovementTransform: Transform = {
  collection: 'inventorymovements',
  tables: [inventoryMovements],
  map(d) {
    return [[inventoryMovements, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      itemId: oid(d.item), // kept even when the item was deleted (orphan; see notes)
      type: str(d.type),
      change: num(d.change),
      quantityAfter: num(d.quantityAfter),
      reasonCode: str(d.reasonCode),
      reason: str(d.reason),
      unitCost: num(d.unitCost),
      supplier: str(d.supplier),
      reference: str(d.reference),
      batchExpiry: date(d.batchExpiry),
      prescriptionId: oid(d.prescription),
      prescriptionCode: str(d.prescriptionCode),
      performedById: oid(d.performedBy),
      performedByName: str(d.performedByName),
      createdAt: stamps(d).createdAt,
    }]];
  },
};

export const inventoryTransforms: Transform[] = [
  medicineTransform,
  serviceTransform,
  productTransform,
  inventoryItemTransform,
  inventoryMovementTransform,
];
