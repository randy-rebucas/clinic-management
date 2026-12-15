import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  inventoryItems,
  medicalRepresentativeVisitProducts,
  medicalRepresentatives,
  repStockLinks,
  repTenants,
  roles,
  tenants,
  users,
} from '@/lib/db/schema';
import type { RepOwner } from '@/lib/data/rep-common';
import {
  addRepClinic,
  answerClinicDelivery,
  answerClinicRepVisit,
  bookedSlotCounts,
  bumpRepVisitMetrics,
  cancelRepDelivery,
  clinicDeliveryState,
  clinicRepVisitState,
  clinicVisitHistory,
  countOwnActiveProducts,
  deleteRepProduct,
  deleteRepVisit,
  getClinicRepVisit,
  getRepVisit,
  insertRepDelivery,
  insertRepProduct,
  insertRepVisit,
  listClinicDeliveries,
  listClinicRepVisits,
  listRepDeliveries,
  listRepProducts,
  listRepVisits,
  markVisitsReminded,
  memberVisitStats,
  mutedRepUserIds,
  productExpiryBuckets,
  removeRepClinic,
  repDashboardFigures,
  repHasOpenBooking,
  repProfileForVisits,
  repVisitOutcomeGroups,
  setDeliveryLineStock,
  updateRepProduct,
  updateRepVisit,
  upsertStockLink,
  visitDeliveryStatuses,
  visitsDueReminder,
  type NewRepVisit,
  type ProductValues,
} from '@/lib/data/rep-field';
import { resetDb } from './db';

const db = () => getDb();
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

async function tenant(name = 'Clinic') {
  const id = newId();
  await db().insert(tenants).values({ id, name, subdomain: `t${id.slice(-8)}` });
  return id;
}

async function user(tenantId: string) {
  const [role] = await db().insert(roles).values({ id: newId(), name: 'doctor', displayName: 'Doctor', tenantId }).onConflictDoNothing().returning();
  const roleId = role?.id ?? (await db().select().from(roles).where(eq(roles.tenantId, tenantId)))[0].id;
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId, name: 'User', email: `${id}@x.dev`, password: 'x' });
  return id;
}

/** A rep with a login user; returns their owner scope and profile id. */
async function rep(home: string, opts: { notificationsEnabled?: boolean } = {}) {
  const userId = await user(home);
  const repId = newId();
  await db()
    .insert(medicalRepresentatives)
    .values({ id: repId, userId, firstName: 'Rita', lastName: 'Rep', email: `${repId}@rep.dev`, phone: '09170000000', company: 'Pharma Co', ...opts } as any);
  const owner: RepOwner = { userId, tenantId: null };
  return { owner, repId, userId };
}

const product = (over: Partial<ProductValues> = {}): ProductValues => ({
  name: 'Amlodipine',
  category: 'Cardio',
  manufacturer: 'Acme',
  description: 'CCB',
  packaging: 'Box of 30',
  expiryDate: day('2027-03-31'),
  status: 'active',
  ...over,
});

const visit = (over: Partial<NewRepVisit> = {}): NewRepVisit => ({
  clinicName: 'St. Luke',
  clinicLocation: 'QC',
  purpose: 'Detailing',
  date: day('2026-12-20'),
  time: '09:00',
  duration: 30,
  status: 'scheduled',
  notes: 'bring samples',
  ...over,
});

beforeEach(resetDb);
afterAll(closeDb);

describe('rep visits', () => {
  it('inserts with products in order, lists newest first and leaves empty productIds out', async () => {
    const home = await tenant();
    const { owner } = await rep(home);
    const p1 = await insertRepProduct(owner, product({ name: 'B' }));
    const p2 = await insertRepProduct(owner, product({ name: 'A' }));
    const a = await insertRepVisit(owner, visit({ date: day('2026-12-01') }), [p1._id, p2._id]);
    const b = await insertRepVisit(owner, visit({ date: day('2026-12-02') }));

    expect(a.productIds).toEqual([p1._id, p2._id]);
    expect(b).not.toHaveProperty('productIds');
    expect(b).not.toHaveProperty('clinicId');
    expect(b).not.toHaveProperty('aiBrief');

    const page = await listRepVisits(owner, {}, 'desc', 0, 10);
    expect(page.total).toBe(2);
    expect(page.data.map((v) => v._id)).toEqual([b._id, a._id]);
    expect(page.data[1].productIds).toEqual([p1._id, p2._id]);

    // Another rep sees none of it
    const other = await rep(home);
    expect((await listRepVisits(other.owner, {}, 'desc', 0, 10)).total).toBe(0);
    expect(await getRepVisit(other.owner, a._id)).toBeNull();
  });

  it('filters by own log entries vs a clinic and groups outcomes', async () => {
    const home = await tenant();
    const clinic = await tenant('Booked Clinic');
    const { owner } = await rep(home);
    await insertRepVisit(owner, visit({ clinicId: clinic, status: 'requested', date: day('2026-12-20') }));
    await insertRepVisit(owner, visit({ status: 'completed', date: day('2026-12-01') }));
    await insertRepVisit(owner, visit({ status: 'scheduled', date: day('2026-12-02') }));

    expect((await listRepVisits(owner, { clinicId: clinic }, 'asc', 0, 10)).total).toBe(1);
    expect((await listRepVisits(owner, { own: true }, 'asc', 0, 10)).total).toBe(2);
    expect((await listRepVisits(owner, { statuses: ['completed'] }, 'asc', 0, 10)).total).toBe(1);

    // Statuses are ignored: every outcome, split by before today
    const groups = await repVisitOutcomeGroups(owner, { own: true }, day('2026-12-14'));
    expect(groups.sort((a, b) => a._id.status.localeCompare(b._id.status))).toEqual([
      { _id: { status: 'completed', past: true }, n: 1 },
      { _id: { status: 'scheduled', past: true }, n: 1 },
    ]);
  });

  it('updates with a status guard, clears unset columns and replaces products', async () => {
    const home = await tenant();
    const { owner } = await rep(home);
    const p1 = await insertRepProduct(owner, product());
    const p2 = await insertRepProduct(owner, product({ name: 'Other' }));
    const v = await insertRepVisit(owner, visit(), [p1._id]);

    expect(await updateRepVisit(owner, v._id, { set: { purpose: 'x' } }, 'requested')).toBeNull();

    const updated = await updateRepVisit(owner, v._id, { set: { purpose: 'Follow-up' }, unset: ['notes'], productIds: [p2._id, p1._id] }, 'scheduled');
    expect(updated).toMatchObject({ purpose: 'Follow-up', productIds: [p2._id, p1._id] });
    expect(updated).not.toHaveProperty('notes');
    const links = await db().select().from(medicalRepresentativeVisitProducts).where(eq(medicalRepresentativeVisitProducts.visitId, v._id));
    expect(links.sort((x, y) => x.position - y.position).map((l) => l.productId)).toEqual([p2._id, p1._id]);
  });

  it('refuses to delete an open clinic booking but deletes a log entry', async () => {
    const home = await tenant();
    const clinic = await tenant();
    const { owner } = await rep(home);
    const open = await insertRepVisit(owner, visit({ clinicId: clinic, status: 'requested' }));
    const log = await insertRepVisit(owner, visit());

    expect(await deleteRepVisit(owner, open._id)).toBe('active');
    expect(await deleteRepVisit(owner, log._id)).toBe('deleted');
    expect(await deleteRepVisit(owner, log._id)).toBe('missing');
  });

  it('knows open bookings and the clinic slot counts', async () => {
    const home = await tenant();
    const clinic = await tenant();
    const { owner } = await rep(home);
    const v = await insertRepVisit(owner, visit({ clinicId: clinic, status: 'scheduled', time: '10:00' }));
    await insertRepVisit(owner, visit({ clinicId: clinic, status: 'requested', time: '10:00' })); // not approved: no slot
    await insertRepVisit(owner, visit({ clinicId: clinic, status: 'declined', time: '11:00' }));

    expect(await repHasOpenBooking(owner, clinic, day('2026-12-20'))).toBe(true);
    expect(await repHasOpenBooking(owner, clinic, day('2026-12-21'))).toBe(false);
    expect(await bookedSlotCounts(clinic, day('2026-12-20'))).toEqual({ '10:00': 1 });
    expect(await bookedSlotCounts(clinic, day('2026-12-20'), v._id)).toEqual({});
  });

  it('builds the per-clinic history', async () => {
    const home = await tenant();
    const clinic = await tenant();
    const { owner } = await rep(home);
    await insertRepVisit(owner, visit({ clinicId: clinic, status: 'completed', date: day('2026-11-01') }));
    await insertRepVisit(owner, visit({ clinicId: clinic, status: 'requested', date: day('2026-12-20') }));
    await insertRepVisit(owner, visit({ linkedClinicId: clinic, status: 'completed', date: day('2026-11-10') }));

    const history = await clinicVisitHistory(owner, [clinic], day('2026-12-14'));
    const h = history.get(clinic)!;
    expect(h).toBeTruthy();
    expect(h).toEqual({ lastDone: '2026-11-10', nextOpen: '2026-12-20 09:00', nextBooked: '2026-12-20 09:00' });
  });
});

describe('rep profile bits', () => {
  it('reads the profile with clinics, adds/removes clinics and bumps metrics', async () => {
    const home = await tenant();
    const clinic = await tenant();
    const { owner, repId } = await rep(home);
    await addRepClinic(repId, clinic);
    await addRepClinic(repId, clinic); // idempotent
    let profile = await repProfileForVisits(owner);
    expect(profile).toMatchObject({ _id: repId, firstName: 'Rita', tenantIds: [clinic] });

    await removeRepClinic(repId, clinic);
    profile = await repProfileForVisits(owner);
    expect(profile!.tenantIds).toEqual([]);
    expect(await db().select().from(repTenants)).toEqual([]);

    await bumpRepVisitMetrics(repId, 'completed');
    await bumpRepVisitMetrics(repId, 'cancelled');
    const [row] = await db().select().from(medicalRepresentatives).where(eq(medicalRepresentatives.id, repId));
    expect([row.performanceTotalVisits, row.performanceCompletedVisits, row.performanceCancelledVisits]).toEqual([2, 1, 1]);
  });

  it('finds muted reps', async () => {
    const home = await tenant();
    const a = await rep(home);
    const b = await rep(home, { notificationsEnabled: false });
    const muted = await mutedRepUserIds([a.userId, b.userId]);
    expect([...muted]).toEqual([b.userId]);
  });
});

describe('rep products', () => {
  it('lists, buckets by expiry, updates and counts active ones', async () => {
    const home = await tenant();
    const { owner } = await rep(home);
    const soon = await insertRepProduct(owner, product({ name: 'Soon', expiryDate: day('2027-01-01') }));
    const later = await insertRepProduct(owner, product({ name: 'Later', expiryDate: day('2028-01-01'), dosage: 'Once daily' }));
    await insertRepProduct(owner, product({ name: 'Old', status: 'inactive' }));

    const byName = await listRepProducts(owner, { status: 'active' }, 'name', 0, 10);
    expect(byName.data.map((p) => p.name)).toEqual(['Later', 'Soon']);
    expect(byName.data[1]).not.toHaveProperty('dosage');
    expect((await listRepProducts(owner, { search: 'soo' }, 'newest', 0, 10)).total).toBe(1);

    expect(await productExpiryBuckets(owner, [{ key: 'soon', before: day('2027-06-01') }])).toEqual({ soon: 1, later: 1 });
    expect(await countOwnActiveProducts(owner, [soon._id, later._id, newId()])).toBe(2);

    const updated = await updateRepProduct(owner, later._id, { dosage: null, name: 'Later 2' });
    expect(updated).toMatchObject({ name: 'Later 2' });
    expect(updated).not.toHaveProperty('dosage');
  });

  it('deletes a product unless a delivery names it, dropping its visit links', async () => {
    const home = await tenant();
    const clinic = await tenant();
    const { owner, repId } = await rep(home);
    const kept = await insertRepProduct(owner, product());
    const gone = await insertRepProduct(owner, product({ name: 'Gone' }));
    const v = await insertRepVisit(owner, visit({ clinicId: clinic, status: 'completed' }), [kept._id, gone._id]);
    await insertRepDelivery(owner, {
      medicalRepresentativeId: repId,
      repName: 'Rita Rep',
      clinicId: clinic,
      clinicName: 'Clinic',
      visitId: v._id,
      kind: 'sample',
      lines: [{ productId: kept._id, productName: 'Amlodipine', quantity: 2, unit: 'box' }],
    });

    expect(await deleteRepProduct(owner, kept._id)).toBe('in-deliveries');
    expect(await deleteRepProduct(owner, gone._id)).toBe('deleted');
    expect(await deleteRepProduct(owner, gone._id)).toBe('missing');
    expect((await getRepVisit(owner, v._id))!.productIds).toEqual([kept._id]);
  });
});

describe('deliveries', () => {
  async function setup() {
    const home = await tenant();
    const clinic = await tenant('Clinic');
    const staff = await user(clinic);
    const r = await rep(home);
    const p = await insertRepProduct(r.owner, product());
    const v = await insertRepVisit(r.owner, visit({ clinicId: clinic, status: 'completed' }));
    const d = await insertRepDelivery(r.owner, {
      medicalRepresentativeId: r.repId,
      repName: 'Rita Rep',
      clinicId: clinic,
      clinicName: 'Clinic',
      visitId: v._id,
      kind: 'delivery',
      lines: [
        { productId: p._id, productName: 'Amlodipine', quantity: 3, unit: 'box', packSize: { count: 30, unit: 'tab' } },
        { productId: p._id, productName: 'Amlodipine', quantity: 1, unit: 'strip' },
      ],
    });
    return { ...r, clinic, staff, p, v, d };
  }

  it('records lines without _id and lists them for rep and clinic', async () => {
    const { owner, clinic, p, v, d } = await setup();
    expect(d).not.toHaveProperty('tenantId');
    expect(d.lines).toHaveLength(2);
    expect(d.lines[0]).not.toHaveProperty('_id');
    expect(d.lines[0]).toMatchObject({ productId: p._id, quantity: 3, packSize: { count: 30, unit: 'tab' } });

    expect((await listRepDeliveries(owner, { productId: p._id }, 0, 10)).total).toBe(1);
    expect((await listRepDeliveries(owner, { visitId: newId() }, 0, 10)).total).toBe(0);
    expect(await visitDeliveryStatuses(owner, v._id)).toEqual(['pending']);

    const forClinic = await listClinicDeliveries(clinic, 'pending', 0, 10);
    expect(forClinic.total).toBe(1);
    expect(forClinic.counts).toEqual({ pending: 1 });
    expect(forClinic.data[0]).not.toHaveProperty('userId');
  });

  it('cancels only while pending', async () => {
    const { owner, d } = await setup();
    expect(await cancelRepDelivery(owner, d._id)).toBe('cancelled');
    expect(await cancelRepDelivery(owner, d._id)).toBe('closed');
    expect(await cancelRepDelivery(owner, newId())).toBe('missing');
  });

  it('receives once, recording quantities and stock, and remembers stock links', async () => {
    const { clinic, staff, p, d } = await setup();
    const item = newId();
    await db().insert(inventoryItems).values({ id: item, tenantId: clinic, name: 'Amlodipine 5mg', category: 'medicine', quantity: 0, unit: 'tab' } as any);

    const answered = await answerClinicDelivery(clinic, d._id, { status: 'received', respondedAt: new Date(), respondedBy: staff }, [3, 0]);
    expect(answered).toMatchObject({ status: 'received', respondedBy: staff });
    expect(answered!.lines.map((l: any) => l.receivedQuantity)).toEqual([3, 0]);
    expect(await answerClinicDelivery(clinic, d._id, { status: 'rejected', respondedAt: new Date(), respondedBy: staff }, null)).toBeNull();

    await setDeliveryLineStock(d._id, [{ position: 0, inventoryItemId: item, unitsPerPack: 30, stockQuantity: 90 }]);
    const state = await clinicDeliveryState(clinic, d._id);
    expect(state!.lines[0]).toMatchObject({ inventoryItemId: item, unitsPerPack: 30, stockQuantity: 90 });

    await upsertStockLink(clinic, { productId: p._id, deliveryUnit: 'box', inventoryItemId: item, unitsPerPack: 30, updatedBy: staff });
    await upsertStockLink(clinic, { productId: p._id, deliveryUnit: 'box', inventoryItemId: item, unitsPerPack: 20, updatedBy: staff });
    const links = await db().select().from(repStockLinks);
    expect(links).toHaveLength(1);
    expect(links[0].unitsPerPack).toBe(20);
  });
});

describe('the clinic side of visits', () => {
  it('lists booked visits with the rep and products populated, hiding the repâ€™s notes', async () => {
    const home = await tenant();
    const clinic = await tenant();
    const { owner, repId } = await rep(home);
    const p = await insertRepProduct(owner, product());
    const v = await insertRepVisit(owner, visit({ clinicId: clinic, medicalRepresentativeId: repId, status: 'requested' }), [p._id]);

    const page = await listClinicRepVisits(clinic, {}, 'asc', 0, 10);
    expect(page.total).toBe(1);
    expect(page.counts).toEqual({ requested: 1 });
    const doc = page.data[0];
    expect(doc).not.toHaveProperty('notes');
    expect(doc).not.toHaveProperty('tenantId');
    expect(doc.medicalRepresentativeId).toMatchObject({ _id: repId, firstName: 'Rita', company: 'Pharma Co' });
    expect(doc.productIds).toEqual([expect.objectContaining({ _id: p._id, name: 'Amlodipine' })]);
    expect(await getClinicRepVisit(clinic, v._id)).toMatchObject({ _id: v._id });
    expect(await getClinicRepVisit(await tenant(), v._id)).toBeNull();
  });

  it('answers guarded on status, and checks in once', async () => {
    const home = await tenant();
    const clinic = await tenant();
    const staff = await user(clinic);
    const { owner, repId } = await rep(home);
    const v = await insertRepVisit(owner, visit({ clinicId: clinic, medicalRepresentativeId: repId, status: 'requested' }));

    const state = await clinicRepVisitState(clinic, v._id);
    expect(state).toMatchObject({ status: 'requested', medicalRepresentativeId: repId });

    const approved = await answerClinicRepVisit(clinic, v._id, 'requested', { status: 'scheduled', respondedBy: staff, respondedAt: new Date() }, false);
    expect(approved).toMatchObject({ status: 'scheduled', respondedBy: staff, notes: 'bring samples' });
    expect(await answerClinicRepVisit(clinic, v._id, 'requested', { status: 'declined' }, false)).toBeNull();

    expect(await answerClinicRepVisit(clinic, v._id, 'scheduled', { checkedInAt: new Date(), checkedInBy: staff }, true)).toBeTruthy();
    expect(await answerClinicRepVisit(clinic, v._id, 'scheduled', { checkedInAt: new Date(), checkedInBy: staff }, true)).toBeNull();
  });
});

describe('dashboard, team stats and reminders', () => {
  it('counts the month, upcoming, requests, products and today', async () => {
    const home = await tenant();
    const clinic = await tenant();
    const { owner, userId } = await rep(home);
    await insertRepProduct(owner, product({ expiryDate: day('2027-01-01') }));
    await insertRepProduct(owner, product({ expiryDate: day('2028-01-01') }));
    await insertRepVisit(owner, visit({ date: day('2026-12-14'), time: '08:00' }));
    await insertRepVisit(owner, visit({ date: day('2026-12-20') }));
    await insertRepVisit(owner, visit({ date: day('2026-12-03'), status: 'completed' }));
    await insertRepVisit(owner, visit({ date: day('2026-12-04'), status: 'cancelled' }));
    await insertRepVisit(owner, visit({ clinicId: clinic, date: day('2026-12-22'), status: 'requested' }));

    const figures = await repDashboardFigures(
      owner,
      {
        todayStart: day('2026-12-14'),
        monthStart: day('2026-12-01'),
        nextMonthStart: day('2027-01-01'),
        trendStart: day('2026-12-01'),
        trendEnd: day('2027-01-01'),
        expiryBefore: day('2027-02-01'),
      },
      5
    );
    expect(figures.counts).toEqual({
      totalVisits: 5,
      visitsThisMonth: 4,
      completedThisMonth: 1,
      upcomingVisits: 2,
      pendingRequests: 1,
      activeProducts: 2,
      expiringProducts: 1,
    });
    expect(figures.nextVisits).toHaveLength(2);
    expect(figures.todayVisits).toHaveLength(1);
    expect(figures.todayVisits[0]).toHaveProperty('_id');
    expect(figures.trend.reduce((n: number, t: any) => n + t.completed + t.open, 0)).toBe(4);

    const [stats] = await memberVisitStats([userId], { today: day('2026-12-14'), monthStart: day('2026-12-01'), nextMonth: day('2027-01-01') });
    expect(stats).toMatchObject({ userId, visitsThisMonth: 4, completedThisMonth: 1, upcoming: 2, pendingRequests: 1 });
    expect(stats.lastVisitAt!.toISOString()).toBe('2026-12-03T00:00:00.000Z');
  });

  it('finds unreminded scheduled visits in the window and marks them', async () => {
    const home = await tenant();
    const { owner } = await rep(home);
    const due = await insertRepVisit(owner, visit({ date: day('2026-12-15') }));
    await insertRepVisit(owner, visit({ date: day('2026-12-15'), status: 'requested' }));
    await insertRepVisit(owner, visit({ date: day('2026-12-30') }));

    const rows = await visitsDueReminder(day('2026-12-14'), new Date('2026-12-15T10:00:00Z'), 50);
    expect(rows.map((r) => r._id)).toEqual([due._id]);
    await markVisitsReminded([due._id], new Date());
    expect(await visitsDueReminder(day('2026-12-14'), new Date('2026-12-15T10:00:00Z'), 50)).toEqual([]);
  });
});

