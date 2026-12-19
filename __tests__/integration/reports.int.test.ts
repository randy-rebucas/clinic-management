import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  appointments,
  doctors,
  inventoryItems,
  inventoryMovements,
  invoiceDiscounts,
  invoiceItems,
  invoicePayments,
  invoices,
  patients,
  patientTenants,
  roles,
  tenants,
  users,
  visitDiagnoses,
  visits,
} from '@/lib/db/schema';
import {
  activeDoctorCount,
  appointmentCount,
  appointmentStatusMix,
  birBookRows,
  consultationFigures,
  dashboardAppointments,
  dashboardTrend,
  doctorProfileOf,
  hmoClaimFigures,
  incomeFigures,
  inventoryFigures,
  invoiceDashboardFigures,
  invoiceStatusSummary,
  providerVisits,
  visitCount,
} from '@/lib/data/reports';
import { resetDb } from './db';

const db = () => getDb();
const TZ = 'Asia/Manila';
// June 2026 in Manila (UTC+8).
const START = new Date('2026-05-31T16:00:00Z');
const END = new Date('2026-06-30T15:59:59.999Z');
const at = (iso: string) => new Date(iso);

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], firstName = 'Ana') {
  const id = newId();
  await db().insert(patients).values({ id, firstName, lastName: 'Reyes', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', phone: '09171234567' });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function user(tenantId: string, roleName: 'doctor' | 'nurse', name: string, doctorProfileId?: string) {
  let [role] = await db().select().from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, roleName)));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: roleName, displayName: roleName, tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name, email: `${id}@x.dev`, password: 'x', doctorProfileId });
  return id;
}

async function doctor(tenantId: string, status: 'active' | 'inactive' = 'active') {
  const id = newId();
  await db().insert(doctors).values({ id, tenantId, firstName: 'Jo', lastName: 'Cruz', email: `${id}@x.dev`, status });
  return id;
}

async function invoice(tenantId: string, patientId: string | null, v: Partial<typeof invoices.$inferInsert>) {
  const id = newId();
  await db().insert(invoices).values({ id, tenantId, patientId, invoiceNumber: `INV-${id.slice(-6)}`, ...v });
  return id;
}

const pay = (invoiceId: string, position: number, method: 'cash' | 'gcash', amount: number, date: Date) =>
  db().insert(invoicePayments).values({ id: newId(), invoiceId, position, method, amount, date });

beforeEach(resetDb);
afterAll(closeDb);

describe('billing reports', () => {
  it('income: billed by raise date, collected by payment date, refunds apart', async () => {
    const t = await tenant('alpha');
    const other = await tenant('beta');
    const p = await patient([t]);
    const a = await invoice(t, p, { total: 1000, totalPaid: 600, outstandingBalance: 400, status: 'partial', tax: 50, professionalFee: 300, createdAt: at('2026-06-02T02:00:00Z') });
    await db().insert(invoiceItems).values([
      { id: newId(), invoiceId: a, position: 0, category: 'consultation', total: 700 },
      { id: newId(), invoiceId: a, position: 1, total: 300 },
    ]);
    await db().insert(invoiceDiscounts).values({ id: newId(), invoiceId: a, position: 0, type: 'promotional', amount: 25 });
    await pay(a, 0, 'cash', 400, at('2026-06-02T03:00:00Z'));
    await pay(a, 1, 'gcash', 200, at('2026-07-01T01:00:00Z')); // after the window
    // Raised in May, paid in June: collected but not billed.
    const may = await invoice(t, p, { total: 500, totalPaid: 500, status: 'paid', createdAt: at('2026-05-20T02:00:00Z') });
    await pay(may, 0, 'gcash', 500, at('2026-06-01T00:30:00Z')); // 08:30 Manila, 1 June
    const refunded = await invoice(t, p, { total: 300, totalPaid: 300, status: 'refunded', createdAt: at('2026-06-10T02:00:00Z') });
    await pay(refunded, 0, 'cash', 300, at('2026-06-10T02:00:00Z'));
    await invoice(other, null, { total: 9999, createdAt: at('2026-06-03T02:00:00Z') });

    const f = await incomeFigures(t, TZ, START, END);
    expect(f).toMatchObject({ billed: 1000, invoices: 1, stillOwed: 400, discounts: 25, tax: 50, professionalFees: 300, refunded: { count: 1, amount: 300 }, collected: 900, payments: 2 });
    expect(Object.fromEntries(f.billedByDay)).toEqual({ '2026-06-02': 1000 });
    expect(Object.fromEntries(f.collectedByDay)).toEqual({ '2026-06-01': 500, '2026-06-02': 400 });
    expect(Object.fromEntries(f.byMethod)).toEqual({ cash: 400, gcash: 500 });
    expect(Object.fromEntries(f.byCategory)).toEqual({ consultation: 700, other: 300 });

    const dash = await invoiceDashboardFigures(t, START, END);
    // Raised in June: a and the refunded one; their payments (any date) by method.
    expect(dash).toEqual({ revenue: 900, billed: 1300, outstanding: 400, outstandingCount: 1, paymentsByMethod: { cash: 700, gcash: 200 } });
    expect((await invoiceStatusSummary(t, START, END)).sort((x, y) => x.status.localeCompare(y.status))).toEqual([
      { status: 'partial', count: 1, totalPaid: 600, outstanding: 400 },
      { status: 'refunded', count: 1, totalPaid: 300, outstanding: 0 },
    ]);
  });

  it('BIR books: serial invoices in issue order with discounts and the clinic’s patient only', async () => {
    const t = await tenant('alpha');
    const mine = await patient([t], 'Ana');
    const notMine = await patient([], 'Zed');
    const one = await invoice(t, mine, {
      total: 800,
      status: 'paid',
      birSerialNo: '0002',
      birIssuedAt: at('2026-06-05T01:00:00Z'),
      taxBreakdown: { regime: 'vat', grossSales: 1000, vatableSales: 0, vatAmount: 0, vatExemptSales: 1000, zeroRatedSales: 0, lessVat: 0, statutoryDiscount: 200 },
    });
    await db().insert(invoiceDiscounts).values({ id: newId(), invoiceId: one, position: 0, type: 'senior', amount: 200, idNumber: 'OSCA-1' });
    await invoice(t, notMine, { total: 100, status: 'refunded', birSerialNo: '0001', birIssuedAt: at('2026-06-04T17:00:00Z') });
    await invoice(t, mine, { total: 100, birSerialNo: '0003', birIssuedAt: at('2026-07-02T01:00:00Z') });
    await invoice(t, mine, { total: 100 });

    const rows = await birBookRows(t, TZ, START, END, 10);
    expect(rows.map((r) => [r.serialNo, r.issuedAt, r.status])).toEqual([
      ['0001', '2026-06-05', 'refunded'],
      ['0002', '2026-06-05', 'paid'],
    ]);
    expect(rows[0].patient).toBeNull();
    expect(rows[1]).toMatchObject({ total: 800, patient: { firstName: 'Ana', lastName: 'Reyes' }, discounts: [{ type: 'senior', amount: 200, idNumber: 'OSCA-1' }] });
    expect(rows[1].taxBreakdown?.vatExemptSales).toBe(1000);
    expect(await birBookRows(t, TZ, START, END, 1)).toHaveLength(1);
  });

  it('HMO claims: status default, claimed amount, insurer totals and the oldest open', async () => {
    const t = await tenant('alpha');
    const p = await patient([t]);
    const now = at('2026-06-30T00:00:00Z');
    await invoice(t, p, { total: 1000, insuranceProvider: ' Maxicare ', insuranceCoverageAmount: 800, createdAt: at('2026-06-20T00:00:00Z') });
    await invoice(t, p, { total: 500, insuranceProvider: 'Maxicare', insuranceStatus: 'paid', createdAt: at('2026-06-01T00:00:00Z') });
    await invoice(t, p, { total: 300, insuranceProvider: 'Intellicare', insuranceStatus: 'rejected', createdAt: at('2026-06-02T00:00:00Z') });
    const oldest = await invoice(t, p, { total: 200, insuranceProvider: 'Intellicare', insuranceStatus: 'approved', insuranceClaimNumber: 'C-1', createdAt: at('2026-05-01T00:00:00Z') });
    await invoice(t, p, { total: 999, insuranceProvider: 'Maxicare', status: 'refunded' });
    await invoice(t, p, { total: 999, insuranceProvider: '' });

    const f = await hmoClaimFigures(t, now);
    expect(Object.fromEntries(f.byStatus)).toEqual({
      pending: { n: 1, amount: 800 },
      paid: { n: 1, amount: 500 },
      rejected: { n: 1, amount: 300 },
      approved: { n: 1, amount: 200 },
    });
    expect(f.avgDaysPending).toBe(10);
    expect(f.byInsurer).toEqual([
      { insurer: 'Maxicare', claims: 2, amount: 1300, open: 800, rejected: 0, paid: 500 },
      { insurer: 'Intellicare', claims: 2, amount: 500, open: 200, rejected: 1, paid: 0 },
    ]);
    expect(f.oldest.map((r) => r._id)[0]).toBe(oldest);
    expect(f.oldest[0]).toMatchObject({ ageDays: 60, claimStatus: 'approved', claimAmount: 200, provider: 'Intellicare', claimNumber: 'C-1', patient: { firstName: 'Ana' } });
  });
});

describe('clinical reports and dashboards', () => {
  it('consultations by day, type, status and provider; visit counts', async () => {
    const t = await tenant('alpha');
    const p = await patient([t]);
    const doc = await user(t, 'doctor', 'Dr Jo');
    const otherClinic = await tenant('beta');
    const outsider = await user(otherClinic, 'doctor', 'Elsewhere');
    await db().insert(visits).values([
      { id: newId(), tenantId: t, patientId: p, providerId: doc, date: at('2026-06-01T17:00:00Z'), visitType: 'follow-up' },
      { id: newId(), tenantId: t, patientId: p, providerId: doc, date: at('2026-06-03T01:00:00Z'), status: 'closed' },
      { id: newId(), tenantId: t, patientId: p, providerId: outsider, date: at('2026-06-03T01:00:00Z') },
      { id: newId(), tenantId: t, patientId: p, date: at('2026-06-03T01:00:00Z') },
      { id: newId(), tenantId: t, patientId: p, providerId: doc, date: at('2026-06-04T01:00:00Z'), status: 'cancelled' },
      { id: newId(), tenantId: t, patientId: p, providerId: doc, date: at('2026-07-04T01:00:00Z') },
    ]);

    const f = await consultationFigures(t, TZ, START, END);
    expect(f.cancelled).toBe(1);
    expect(Object.fromEntries(f.byDay)).toEqual({ '2026-06-02': 1, '2026-06-03': 3 });
    expect(Object.fromEntries(f.byType)).toEqual({ 'follow-up': 1, consultation: 3 });
    expect(Object.fromEntries(f.byStatus)).toEqual({ open: 3, closed: 1 });
    expect(f.byProvider).toEqual(
      expect.arrayContaining([
        { providerId: doc, name: 'Dr Jo', n: 2 },
        { providerId: outsider, name: null, n: 1 },
        { providerId: null, name: null, n: 1 },
      ])
    );
    expect(f.byProvider[0]).toMatchObject({ providerId: doc });
    expect(await visitCount(t, START, END)).toBe(4);
  });

  it('dashboard appointments, counts, trend, status mix and a doctor’s own view', async () => {
    const t = await tenant('alpha');
    const p = await patient([t]);
    const stranger = await patient([], 'Zed');
    const d1 = await doctor(t);
    const d2 = await doctor(t);
    await doctor(t, 'inactive');
    const u1 = await user(t, 'doctor', 'Dr One', d1);
    const nurse = await user(t, 'nurse', 'Nurse');
    const appt = (doctorId: string | null, iso: string, time: string, status: 'scheduled' | 'confirmed' | 'cancelled' | 'completed', patientId = p, providerId?: string) =>
      db().insert(appointments).values({ id: newId(), tenantId: t, patientId, doctorId, providerId, appointmentDate: at(iso), appointmentTime: time, status, appointmentCode: `A-${iso.slice(5, 10)}-${time}` });
    // 10 June Manila = 2026-06-09T16:00Z.
    await appt(d1, '2026-06-09T16:00:00Z', '10:00', 'scheduled');
    await appt(d2, '2026-06-09T16:00:00Z', '09:00', 'confirmed', stranger);
    await appt(null, '2026-06-09T16:00:00Z', '11:00', 'cancelled', p, u1);
    await appt(d1, '2026-06-11T16:00:00Z', '09:00', 'scheduled');
    await appt(d2, '2026-06-25T16:00:00Z', '09:00', 'completed');

    const day = { start: at('2026-06-09T16:00:00Z'), end: at('2026-06-10T15:59:59.999Z') };
    expect(await activeDoctorCount(t)).toBe(2);
    expect(await appointmentCount(t, { ...day, statuses: ['scheduled', 'confirmed'] })).toBe(2);
    expect(await appointmentCount(t, { start: START, end: END })).toBe(5);

    const today = await dashboardAppointments(t, { from: day.start, until: day.end, limit: 10 });
    expect(today.map((a) => a.time)).toEqual(['09:00', '10:00', '11:00']);
    expect(today[0]).toMatchObject({ patient: null, doctor: { _id: d2, firstName: 'Jo' } });
    expect(today[1].patient).toMatchObject({ firstName: 'Ana' });
    const upcoming = await dashboardAppointments(t, { after: day.end, until: at('2026-06-17T15:59:59Z'), statuses: ['scheduled', 'confirmed'], limit: 10 });
    expect(upcoming.map((a) => a.appointmentCode)).toEqual(['A-06-11-09:00']);

    expect(await doctorProfileOf(t, u1)).toBe(d1);
    expect(await doctorProfileOf(t, nurse)).toBeNull();
    const mine = { kind: 'doctor' as const, userId: u1, doctorProfileId: d1 };
    expect((await dashboardAppointments(t, { from: day.start, until: day.end, scope: mine, limit: 10 })).map((a) => a.time)).toEqual(['10:00', '11:00']);
    expect(await dashboardAppointments(t, { from: day.start, until: day.end, scope: { kind: 'doctor', userId: nurse, doctorProfileId: null }, limit: 10 })).toEqual([]);

    expect(await appointmentStatusMix(t, START, END, { kind: 'clinic' })).toEqual({ scheduled: 2, confirmed: 1, cancelled: 1, completed: 1 });
    expect(await appointmentStatusMix(t, START, END, mine)).toEqual({ scheduled: 2, cancelled: 1 });

    const v = newId();
    await db().insert(visits).values({ id: v, tenantId: t, patientId: p, providerId: u1, date: at('2026-06-10T01:00:00Z') });
    await db().insert(visitDiagnoses).values([
      { id: newId(), visitId: v, position: 0, code: 'J00', description: 'Common cold' },
      { id: newId(), visitId: v, position: 1, code: 'I10', description: 'Hypertension', primary: true },
    ]);
    const inv = await invoice(t, p, { total: 700, createdAt: at('2026-06-10T02:00:00Z') });
    await pay(inv, 0, 'cash', 250, at('2026-06-10T03:00:00Z'));

    const visitsMine = await providerVisits(t, u1, START, END, 5);
    expect(visitsMine).toEqual([expect.objectContaining({ _id: v, diagnosis: 'Hypertension', patient: expect.objectContaining({ firstName: 'Ana' }) })]);

    const trend = await dashboardTrend(t, TZ, START, END, { scope: { kind: 'clinic' }, appointments: true, visits: true, money: true });
    expect(Object.fromEntries(trend.appointments)).toEqual({ '2026-06-10': 2, '2026-06-12': 1, '2026-06-26': 1 });
    expect(Object.fromEntries(trend.visits)).toEqual({ '2026-06-10': 1 });
    expect(Object.fromEntries(trend.collected)).toEqual({ '2026-06-10': 250 });
    expect(Object.fromEntries(trend.billed)).toEqual({ '2026-06-10': 700 });
    const trendMine = await dashboardTrend(t, TZ, START, END, { scope: mine, appointments: true, visits: true, money: false });
    expect(Object.fromEntries(trendMine.appointments)).toEqual({ '2026-06-10': 1, '2026-06-12': 1 });
    expect(trendMine.collected.size).toBe(0);
  });
});

describe('inventory report', () => {
  it('stock value, status, most used and losses from the ledger', async () => {
    const t = await tenant('alpha');
    const item = async (name: string, category: 'medicine' | 'supply', quantity: number, unitCost: number, status: 'in-stock' | 'low-stock' = 'in-stock') => {
      const id = newId();
      await db().insert(inventoryItems).values({ id, tenantId: t, name, category, quantity, unitCost, status, unit: 'pcs' });
      return id;
    };
    const para = await item('Paracetamol', 'medicine', 100, 2);
    const amox = await item('Amoxicillin', 'medicine', 10, 15, 'low-stock');
    const gauze = await item('Gauze', 'supply', 50, 1);
    const move = (itemId: string, type: 'dispense' | 'adjustment' | 'restock', change: number, iso: string, extra: Partial<typeof inventoryMovements.$inferInsert> = {}) =>
      db().insert(inventoryMovements).values({ id: newId(), tenantId: t, itemId, type, change, quantityAfter: 0, createdAt: at(iso), ...extra });
    await move(para, 'dispense', -20, '2026-06-05T00:00:00Z');
    await move(para, 'adjustment', -5, '2026-06-06T00:00:00Z', { reasonCode: 'used' });
    await move(amox, 'dispense', -30, '2026-06-07T00:00:00Z');
    await move(gauze, 'adjustment', -4, '2026-06-07T00:00:00Z', { reasonCode: 'damaged', unitCost: 1 });
    await move(gauze, 'restock', 40, '2026-06-08T00:00:00Z', { unitCost: 1.5 });
    await move(para, 'dispense', -99, '2026-07-08T00:00:00Z');

    const f = await inventoryFigures(t, START, END);
    expect(f.byCategory.sort((a, b) => a.category.localeCompare(b.category))).toEqual([
      { category: 'medicine', items: 2, value: 350 },
      { category: 'supply', items: 1, value: 50 },
    ]);
    expect(Object.fromEntries(f.byStatus)).toEqual({ 'in-stock': 2, 'low-stock': 1 });
    expect(f.topValue.map((r) => [r.name, r.value])).toEqual([
      ['Paracetamol', 200],
      ['Amoxicillin', 150],
      ['Gauze', 50],
    ]);
    expect(f.mostUsed.map((r) => [r.name, r.used, r.unitCost])).toEqual([
      ['Amoxicillin', 30, 15],
      ['Paracetamol', 25, 2],
    ]);
    expect(f.restocks).toEqual({ moves: 1, cost: 60 });
    expect(f.lost).toEqual({ moves: 1, cost: 4 });
  });
});
