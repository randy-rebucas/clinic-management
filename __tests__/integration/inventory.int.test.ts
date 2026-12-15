import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('@/lib/automations/inventory-alerts', () => ({ sendLowStockAlert: vi.fn(async () => ({ success: true, sent: true })) }));

vi.mock('@/lib/api/tenant-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(),
}));
vi.mock('@/app/lib/auth-helpers', async (orig) => ({ ...(await orig<typeof import('@/app/lib/auth-helpers')>()), getPermissionChecker: vi.fn(async () => () => true) }));

import { NextRequest } from 'next/server';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { inventoryMovements, membershipTransactions, patients, patientTenants, roles, tenants, users } from '@/lib/db/schema';
import { sendLowStockAlert } from '@/lib/automations/inventory-alerts';
import {
  createItem,
  deleteItem,
  getInventoryItem,
  getInventoryRow,
  inventoryInsights,
  itemLedger,
  itemsAwaitingAlert,
  listInventoryPage,
  recordMovement,
  SkuTakenError,
  stockForMedicine,
  takeStock,
} from '@/lib/data/inventory';
import { applyStockChange } from '@/lib/inventory-stock';
import { createMedicine, listMedicines, medicineNamed, retireMedicine, updateMedicine } from '@/lib/data/medicines';
import { codesWithPrefix, createService, listServices, retireService, ServiceCodeTakenError, updateService } from '@/lib/data/services';
import {
  createMembership,
  expireLapsedMemberships,
  getMembershipDetail,
  listMembershipPage,
  membershipInsights,
  MembershipExistsError,
  recordPoints,
  updateMembership,
} from '@/lib/data/memberships';
import { createPrescription } from '@/lib/data/prescriptions';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { POST as dispense } from '@/app/api/prescriptions/[id]/dispense/route';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], firstName = 'Ana', lastName = 'Reyes') {
  const id = newId();
  await db()
    .insert(patients)
    .values({ id, firstName, lastName, dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', phone: '09171234567' });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function user(tenantId: string) {
  const roleId = newId();
  await db().insert(roles).values({ id: roleId, name: 'admin', displayName: 'Admin', tenantId });
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId, name: 'Pharmacist', email: `${id}@x.dev`, password: 'x' });
  return id;
}

let T: string;
let U: string;

beforeEach(async () => {
  vi.mocked(sendLowStockAlert).mockClear();
  await resetDb();
  T = await tenant('sunrise');
  U = await user(T);
});
afterAll(closeDb);

const ledgerOf = async (itemId: string) =>
  db().select().from(inventoryMovements).where(eq(inventoryMovements.itemId, itemId)).orderBy(inventoryMovements.createdAt);

describe('stock items', () => {
  it('adds an item with its opening stock as the first ledger line and the status worked out', async () => {
    const row = await createItem(T, { name: ' Paracetamol 500 mg ', category: 'medicine', quantity: 8, reorderLevel: 10, sku: '  ' }, U);
    expect(row.name).toBe('Paracetamol 500 mg');
    expect(row.sku).toBeNull();
    expect(row.status).toBe('low-stock');
    const ledger = await ledgerOf(row.id);
    expect(ledger.map((m) => [m.type, m.change, m.quantityAfter])).toEqual([['opening', 8, 8]]);
    // Moving into an alert state sends the alert after commit.
    await vi.waitFor(() => expect(sendLowStockAlert).toHaveBeenCalledWith(expect.objectContaining({ inventoryId: row.id, alertType: 'low-stock' })));
  });

  it('keeps SKUs unique per clinic but lets blanks repeat', async () => {
    await createItem(T, { name: 'Gauze', category: 'supply', sku: 'G-1' }, U);
    await expect(createItem(T, { name: 'Gauze 2', category: 'supply', sku: 'G-1' }, U)).rejects.toBeInstanceOf(SkuTakenError);
    await createItem(T, { name: 'Tape', category: 'supply', sku: '' }, U);
    await createItem(T, { name: 'Cotton', category: 'supply' }, U);
    const other = await tenant('other');
    await createItem(other, { name: 'Gauze', category: 'supply', sku: 'G-1' }, await user(other));
  });

  it('restocks with a ledger line, the delivery details and a recomputed status', async () => {
    const row = await createItem(T, { name: 'Amoxicillin', category: 'medicine', quantity: 2, reorderLevel: 10 }, U);
    const later = new Date('2030-01-31T00:00:00Z');
    const r = await applyStockChange({
      tenantId: T,
      itemId: row.id,
      current: { quantity: 2 },
      input: { fields: { supplier: 'Zuellig', unitCost: 4 }, delta: 50, kind: 'restock', reference: 'DR-1', batchExpiry: later },
      performedBy: U,
    });
    expect(r.ok).toBe(true);
    const saved = (await getInventoryRow(T, row.id))!;
    expect(saved.quantity).toBe(52);
    expect(saved.status).toBe('in-stock');
    expect(saved.supplier).toBe('Zuellig');
    expect(saved.lastRestockedById).toBe(U);
    expect(saved.expiryDate?.toISOString()).toBe(later.toISOString());
    const ledger = await ledgerOf(row.id);
    expect(ledger.at(-1)).toMatchObject({ type: 'restock', change: 50, quantityAfter: 52, supplier: 'Zuellig', reference: 'DR-1', performedById: U });
  });

  it('refuses to take off more than is there, and a count that raced a change', async () => {
    const row = await createItem(T, { name: 'Syringes', category: 'supply', quantity: 5 }, U);
    const short = await applyStockChange({ tenantId: T, itemId: row.id, current: { quantity: 5 }, input: { fields: {}, delta: -6, kind: 'adjustment', reasonCode: 'used' }, performedBy: U });
    expect(short).toEqual({ ok: false, reason: 'short' });
    // The count was read at 7 but the shelf now says 5.
    const raced = await applyStockChange({ tenantId: T, itemId: row.id, current: { quantity: 7 }, input: { fields: { quantity: 3 }, kind: 'count' }, performedBy: U });
    expect(raced).toEqual({ ok: false, reason: 'changed' });
    expect((await getInventoryRow(T, row.id))!.quantity).toBe(5);
    expect(await applyStockChange({ tenantId: T, itemId: newId(), current: { quantity: 1 }, input: { fields: {}, delta: 1 }, performedBy: U })).toEqual({
      ok: false,
      reason: 'not-found',
    });
  });

  it('lets only one of two concurrent take-offs through when both would not fit', async () => {
    const row = await createItem(T, { name: 'Masks', category: 'supply', quantity: 100 }, U);
    const take = () => applyStockChange({ tenantId: T, itemId: row.id, current: { quantity: 100 }, input: { fields: {}, delta: -60, kind: 'adjustment', reasonCode: 'used' }, performedBy: U });
    const results = await Promise.all([take(), take()]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await getInventoryRow(T, row.id))!.quantity).toBe(40);
  });

  it('takes expired units off before a restock, as two ledger lines', async () => {
    const row = await createItem(T, { name: 'Cough syrup', category: 'medicine', quantity: 7, expiryDate: new Date('2020-01-01T00:00:00Z') }, U);
    expect(row.status).toBe('expired');
    const r = await applyStockChange({
      tenantId: T,
      itemId: row.id,
      current: { quantity: 7, expiryDate: row.expiryDate },
      input: { fields: {}, delta: 30, kind: 'restock', discardExpired: true, batchExpiry: new Date('2031-01-01T00:00:00Z') },
      performedBy: U,
    });
    expect(r.ok).toBe(true);
    const ledger = await ledgerOf(row.id);
    expect(ledger.slice(1).map((m) => [m.type, m.change, m.quantityAfter, m.reasonCode])).toEqual([
      ['adjustment', -7, 0, 'expired'],
      ['restock', 30, 30, null],
    ]);
    expect((await getInventoryRow(T, row.id))!.status).toBe('in-stock');
  });

  it('lists a page most urgent first with value and 30-day use, and filters by search and expiry', async () => {
    const out = await createItem(T, { name: 'Zinc', category: 'medicine', quantity: 0, unitCost: 3 }, U);
    const low = await createItem(T, { name: 'Iron', category: 'medicine', quantity: 2, reorderLevel: 10, unitCost: 5 }, U);
    const ok = await createItem(T, { name: 'Aspirin', category: 'medicine', quantity: 100, unitCost: 1.5, expiryDate: new Date(Date.now() + 20 * 86_400_000) }, U);
    await recordMovement({ tenantId: T, itemId: ok.id, type: 'dispense', change: -12, quantityAfter: 88 });
    await recordMovement({ tenantId: T, itemId: ok.id, type: 'adjustment', reasonCode: 'damaged', change: -3, quantityAfter: 85 });
    const page = await listInventoryPage(T, {}, { sort: 'urgent', page: 1, limit: 10 });
    expect(page.total).toBe(3);
    expect(page.rows.map((r) => r._id)).toEqual([out.id, low.id, ok.id]);
    expect(page.rows[2]).toMatchObject({ value: 150, used30: 12 });
    expect((await listInventoryPage(T, { search: 'asp' }, { sort: 'name', page: 1, limit: 10 })).rows.map((r) => r.name)).toEqual(['Aspirin']);
    expect((await listInventoryPage(T, { expiry: '30' }, { sort: 'name', page: 1, limit: 10 })).rows.map((r) => r.name)).toEqual(['Aspirin']);
    expect((await listInventoryPage(T, { reorder: true }, { sort: 'name', page: 1, limit: 10 })).total).toBe(2);
  });

  it('sums the shelf by status and expiry for the insights', async () => {
    await createItem(T, { name: 'A', category: 'supply', quantity: 4, unitCost: 2.5 }, U);
    await createItem(T, { name: 'B', category: 'supply', quantity: 50, unitCost: 1, expiryDate: new Date(Date.now() + 10 * 86_400_000) }, U);
    const { statusRows, reorder, expiryRows } = await inventoryInsights(T);
    expect(Object.fromEntries(statusRows.map((r) => [r.status, r.n]))).toEqual({ 'low-stock': 1, 'in-stock': 1 });
    expect(statusRows.reduce((s, r) => s + r.value, 0)).toBe(60);
    expect(reorder.map((r) => r.name)).toEqual(['A']);
    expect(expiryRows).toEqual([{ key: '30', n: 1, value: 50 }]);
  });

  it('shows the medicine link only for the clinic’s own medicine, and removes an item with its ledger', async () => {
    const med = await createMedicine(T, { name: 'Losartan', form: 'tablet', strength: '50mg', unit: 'mg', route: 'oral', category: 'Antihypertensive' });
    const row = await createItem(T, { name: 'Losartan 50', category: 'medicine', quantity: 30, medicineId: med._id }, U);
    const doc = await getInventoryItem(T, row.id);
    expect(doc?.medicineId).toEqual({ _id: med._id, name: 'Losartan' });
    expect((await itemLedger(T, row.id, { limit: 50, start: new Date(0), usedFrom: new Date(0) })).total).toBe(1);
    expect((await deleteItem(T, row.id))?.id).toBe(row.id);
    expect(await ledgerOf(row.id)).toEqual([]);
    expect(await deleteItem(T, row.id)).toBeNull();
  });

  it('finds the stock a medicine draws from: the linked item first, else an unlinked one by name', async () => {
    const med = await createMedicine(T, { name: 'Cetirizine', form: 'tablet', strength: '10mg', unit: 'mg', route: 'oral', category: 'Antihistamine' });
    const loose = await createItem(T, { name: 'cetirizine', category: 'medicine', quantity: 10 }, U);
    expect((await stockForMedicine(T, { medicineId: med._id, name: 'Cetirizine' }))?.id).toBe(loose.id);
    const linked = await createItem(T, { name: 'Cetirizine 10', category: 'medicine', quantity: 20, medicineId: med._id }, U);
    expect((await stockForMedicine(T, { medicineId: med._id, name: 'Cetirizine' }))?.id).toBe(linked.id);
    expect(await stockForMedicine(T, { name: 'Unknown' })).toBeNull();

    const taken = await db().transaction((tx) => takeStock(T, linked.id, 15, tx));
    expect(taken?.row).toMatchObject({ quantity: 5, status: 'low-stock' });
    expect(taken?.prev).toBe('in-stock');
    expect(await db().transaction((tx) => takeStock(T, linked.id, 6, tx))).toBeNull();
  });

  it('dispenses the same items at once in opposite orders without a deadlock', async () => {
    vi.mocked(requireTenantSession).mockResolvedValue({ tenantId: T, session: { userId: U, email: 'p@x.dev', role: 'admin', tenantId: T } } as any);
    const p = await patient([T]);
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta'];
    const items = [];
    for (const name of names) items.push(await createItem(T, { name, category: 'medicine', quantity: 1000 }, U));
    const write = (order: string[]) => createPrescription(T, { patientId: p, medications: order.map((name) => ({ name, quantity: 1 })) } as any);
    const all = [];
    for (let i = 0; i < 24; i++) all.push(await write(i % 2 ? names : [...names].reverse()));

    const res = await Promise.all(
      all.map((rx) =>
        dispense(new NextRequest(`http://x/api/prescriptions/${rx.id}/dispense`, { method: 'POST', body: JSON.stringify({ quantityDispensed: 4 }) }), {
          params: Promise.resolve({ id: rx.id }),
        })
      )
    );
    expect(res.map((r) => r.status)).toEqual(all.map(() => 200));
    for (const item of items) expect((await getInventoryRow(T, item.id))?.quantity).toBe(1000 - all.length);
  });

  it('lists the items whose alert state has not been reported', async () => {
    const low = await createItem(T, { name: 'Low', category: 'supply', quantity: 1 }, U);
    await createItem(T, { name: 'Fine', category: 'supply', quantity: 100 }, U);
    expect((await itemsAwaitingAlert(T, 10)).map((r) => r.id)).toEqual([low.id]);
  });
});

describe('medicines', () => {
  it('searches by name, generic or brand, finds names case-insensitively and takes medicines off the list', async () => {
    const m = await createMedicine(T, { name: 'Amoxicillin', genericName: 'amoxicillin trihydrate', brandNames: ['Amoxil'], form: 'capsule', strength: '500mg', unit: 'mg', route: 'oral', category: 'Antibiotic' });
    await createMedicine(T, { name: 'Ibuprofen', form: 'tablet', strength: '200mg', unit: 'mg', route: 'oral', category: 'Analgesic' });
    expect((await listMedicines(T, { search: 'moxil' })).map((x) => x.name)).toEqual(['Amoxicillin']);
    expect((await listMedicines(T, { search: 'TRIHYDRATE' })).map((x) => x.name)).toEqual(['Amoxicillin']);
    expect((await medicineNamed(T, 'AMOXICILLIN'))?.id).toBe(m._id);
    expect(await medicineNamed(T, 'amoxicillin', { exceptId: m._id })).toBeNull();

    const saved = await updateMedicine(T, m._id, { standardDosage: '500 mg' }, ['genericName']);
    expect(saved?.after.genericName).toBeNull();
    expect(saved?.after.standardDosage).toBe('500 mg');

    expect(typeof (await retireMedicine(T, m._id))).toBe('object');
    expect(await retireMedicine(T, m._id)).toBe('already');
    expect(await retireMedicine(T, newId())).toBe('not-found');
    expect((await listMedicines(T)).map((x) => x.name)).toEqual(['Ibuprofen']);
    expect((await listMedicines(T, { active: 'all' })).length).toBe(2);
  });
});

describe('services', () => {
  it('keeps codes unique per clinic, lists codes by prefix and takes services off the list', async () => {
    const s = await createService(T, { code: 'CON-001', name: ' Consultation ', category: 'consultation', unitPrice: 500 });
    expect(s.name).toBe('Consultation');
    await expect(createService(T, { code: 'CON-001', name: 'Other', category: 'consultation', unitPrice: 1 })).rejects.toBeInstanceOf(ServiceCodeTakenError);
    await createService(T, { code: 'CON-002', name: 'Follow-up', category: 'consultation', unitPrice: 300, duration: 15.4 });
    expect((await codesWithPrefix(T, 'con')).sort()).toEqual(['CON-001', 'CON-002']);
    expect((await listServices(T, { search: 'follow' }))[0]).toMatchObject({ code: 'CON-002', duration: 15 });

    const changed = await updateService(T, s._id, { unitPrice: 650 }, ['description']);
    expect(changed?.after.unitPrice).toBe(650);
    expect(typeof (await retireService(T, s._id))).toBe('object');
    expect(await retireService(T, s._id)).toBe('already');
    expect((await listServices(T)).map((x) => x.code)).toEqual(['CON-002']);
  });
});

describe('memberships', () => {
  it('numbers memberships, gives both sides the referral bonus, and refuses a second membership', async () => {
    const referrer = await patient([T], 'Ben', 'Cruz');
    const first = await createMembership(T, { patientId: referrer, tier: 'gold', performedById: U, bonus: 100, referrerNote: 'x' });
    expect(first.membershipNumber).toBe('MEM-000001');
    expect(first.discountPercentage).toBe(15);
    expect(first.benefits).toContain('free_consultation_monthly');

    const P = await patient([T]);
    const second = await createMembership(T, { patientId: P, tier: 'bronze', referredById: referrer, performedById: U, bonus: 100, referrerNote: 'Referral bonus (Ana Reyes joined)' });
    expect(second.membershipNumber).toBe('MEM-000002');
    expect(second.points).toBe(100);

    const detail = await getMembershipDetail(T, first.id);
    expect(detail?.points).toBe(100);
    expect(detail?.referrals.map((r) => r._id)).toEqual([P]);
    expect(detail?.referrals[0].membership).toEqual({ _id: second.id, tier: 'bronze' });
    expect(detail?.transactions.map((t) => [t.type, t.points, t.description, t.by])).toEqual([['earn', 100, 'Referral bonus (Ana Reyes joined)', 'Pharmacist']]);
    expect('expiryRemindersSent' in (detail ?? {})).toBe(false);

    await expect(createMembership(T, { patientId: P, tier: 'bronze', performedById: U, bonus: 100, referrerNote: 'x' })).rejects.toBeInstanceOf(MembershipExistsError);
  });

  it('earns and redeems points only while in date and never below zero; corrections work in any state', async () => {
    const P = await patient([T]);
    const m = await createMembership(T, { patientId: P, tier: 'silver', performedById: U, bonus: 100, referrerNote: 'x' });
    const earn = await recordPoints(T, m.id, { type: 'earn', entryPoints: 50, balanceChange: 50, earned: 50, description: 'Visit', performedById: U, inDateOnly: true });
    expect(earn).toMatchObject({ points: 50, totalPointsEarned: 50 });
    const short = await recordPoints(T, m.id, { type: 'redeem', entryPoints: 80, balanceChange: -80, redeemed: 80, description: 'Too much', performedById: U, inDateOnly: true });
    expect(short).toMatchObject({ refused: 'short' });

    await updateMembership(T, m.id, () => ({ status: 'suspended' }));
    expect(await recordPoints(T, m.id, { type: 'earn', entryPoints: 5, balanceChange: 5, earned: 5, description: 'x', performedById: U, inDateOnly: true })).toMatchObject({ refused: 'not-in-date' });
    expect(await recordPoints(T, m.id, { type: 'adjustment', entryPoints: -10, balanceChange: -10, description: 'Fix', performedById: U, inDateOnly: false })).toMatchObject({ points: 40 });

    const txns = await db().select().from(membershipTransactions).where(eq(membershipTransactions.membershipId, m.id)).orderBy(membershipTransactions.position);
    expect(txns.map((t) => [t.position, t.type, t.points])).toEqual([[0, 'earn', 50], [1, 'adjustment', -10]]);
  });

  it('sets the discount from the tier on a change, lists by status and name, and expires lapsed memberships', async () => {
    const a = await patient([T], 'Zed', 'Alpha');
    const b = await patient([T], 'Amy', 'Beta');
    const ma = await createMembership(T, { patientId: a, tier: 'bronze', performedById: U, bonus: 100, referrerNote: 'x' });
    const mb = await createMembership(T, { patientId: b, tier: 'bronze', expiryDate: new Date(Date.now() + 10 * 86_400_000), performedById: U, bonus: 100, referrerNote: 'x' });
    const up = await updateMembership(T, ma.id, () => ({ tier: 'platinum' }));
    expect(up && 'after' in up ? up.after.discountPercentage : null).toBe(20);

    const due = await listMembershipPage(T, { status: 'due', sort: 'newest', page: 1, limit: 10 });
    expect(due.rows.map((r) => r._id)).toEqual([mb.id]);
    const byName = await listMembershipPage(T, { sort: 'name', page: 1, limit: 10 });
    expect(byName.rows.map((r) => r.patient?.lastName)).toEqual(['Alpha', 'Beta']);
    expect((await listMembershipPage(T, { search: 'amy beta', sort: 'newest', page: 1, limit: 10 })).total).toBe(1);
    expect((await listMembershipPage(T, { search: ma.membershipNumber!, sort: 'newest', page: 1, limit: 10 })).rows[0]._id).toBe(ma.id);

    await updateMembership(T, mb.id, () => ({ expiryDate: new Date(Date.now() - 86_400_000) }));
    const insights = await membershipInsights(T, new Date(), 30);
    expect(Object.fromEntries(insights.byStatus.map((r) => [r.status, r.count]))).toEqual({ active: 1, expired: 1 });
    expect(insights.lapsed).toBe(1);
    expect(await expireLapsedMemberships(T, new Date())).toBe(1);
    expect((await listMembershipPage(T, { status: 'expired', sort: 'newest', page: 1, limit: 10 })).rows.map((r) => r.status)).toEqual(['expired']);
  });
});
