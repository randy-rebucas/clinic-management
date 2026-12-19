import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
}));
vi.mock('@/app/api/medical-representatives/_lib/rep-visit-input', async (orig) => ({
  ...(await orig<typeof import('@/app/api/medical-representatives/_lib/rep-visit-input')>()),
  loadRepProfileForVisits: vi.fn(),
}));
vi.mock('@/lib/api/tenant-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(),
  isTenantSessionError: () => false,
}));
vi.mock('@/app/lib/auth-helpers', () => ({
  isAdmin: vi.fn(() => true),
  refuseAccess: vi.fn(() => new Response(null, { status: 403 })),
  requirePermission: vi.fn(async () => null),
}));
vi.mock('@/lib/data/rep-field', () => ({
  getRepVisitCurrent: vi.fn(),
  ownActiveProducts: vi.fn(),
  insertRepDelivery: vi.fn(),
  listRepDeliveries: vi.fn(),
  cancelRepDelivery: vi.fn(),
  clinicDeliveryState: vi.fn(),
  answerClinicDelivery: vi.fn(),
  setDeliveryLineStock: vi.fn(),
  upsertStockLink: vi.fn(),
  repProfileForVisits: vi.fn(),
  countOwnActiveProducts: vi.fn(),
  activeClinicTenant: vi.fn(),
  bookedSlotCounts: vi.fn(),
  bumpRepVisitMetrics: vi.fn(),
}));
vi.mock('@/lib/rep-deliveries', async (orig) => ({
  ...(await orig<typeof import('@/lib/rep-deliveries')>()),
  notifyClinicOfDelivery: vi.fn(),
  notifyRepOfDelivery: vi.fn(),
}));
vi.mock('@/lib/rep-visits', async (orig) => ({
  ...(await orig<typeof import('@/lib/rep-visits')>()),
  getClinicForReps: vi.fn(),
}));
vi.mock('@/lib/rep-billing', () => ({ repBookingAccess: vi.fn() }));
vi.mock('@/lib/inventory-stock', () => ({ applyStockChange: vi.fn() }));
vi.mock('@/app/api/inventory/_lib/create-item', () => ({ createInventoryItem: vi.fn() }));
vi.mock('@/lib/data/inventory', () => ({ getInventoryRow: vi.fn(), itemsNamedLike: vi.fn(async () => []), itemSummaries: vi.fn(async () => new Map()) }));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { loadRepProfileForVisits } from '@/app/api/medical-representatives/_lib/rep-visit-input';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { requirePermission } from '@/app/lib/auth-helpers';
import { getInventoryRow } from '@/lib/data/inventory';
import {
  answerClinicDelivery,
  cancelRepDelivery,
  clinicDeliveryState,
  getRepVisitCurrent,
  insertRepDelivery,
  ownActiveProducts,
  setDeliveryLineStock,
  upsertStockLink,
} from '@/lib/data/rep-field';
import { deliveryClinicOf, notifyClinicOfDelivery, notifyRepOfDelivery } from '@/lib/rep-deliveries';
import { getClinicForReps } from '@/lib/rep-visits';
import { repBookingAccess } from '@/lib/rep-billing';
import { applyStockChange } from '@/lib/inventory-stock';
import { createInventoryItem } from '@/app/api/inventory/_lib/create-item';
import { POST as record } from '@/app/api/medical-representatives/deliveries/route';
import { DELETE as cancel } from '@/app/api/medical-representatives/deliveries/[id]/route';
import { PATCH as answer } from '@/app/api/rep-deliveries/[id]/route';

const USER = '507f1f77bcf86cd7994390aa';
const OWNER = { userId: USER, tenantId: null };
const CLINIC = '507f1f77bcf86cd7994390cc';
const REP = '507f1f77bcf86cd7994390bb';
const VISIT = '507f1f77bcf86cd7994390dd';
const PRODUCT = '507f1f77bcf86cd7994390ee';
const DELIVERY = '507f1f77bcf86cd7994390ff';
const ADMIN = '507f1f77bcf86cd799439011';
const BODY = { visitId: VISIT, kind: 'sample', lines: [{ productId: PRODUCT, quantity: 20, unit: 'boxes', lotNumber: 'L42' }] };

const visit = (v: { clinicId?: string | null; status: string; clinicName?: string }) =>
  vi.mocked(getRepVisitCurrent).mockResolvedValue({
    id: VISIT,
    clinicId: v.clinicId ?? null,
    linkedClinicId: null,
    medicalRepresentativeId: null,
    productIds: [],
    date: new Date('2026-11-03T00:00:00Z'),
    time: '09:00',
    status: v.status as any,
    clinicName: v.clinicName ?? 'Sunrise Clinic',
    purpose: 'x',
  });
const json = (url: string, method: string, body?: unknown) =>
  new NextRequest(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

describe('deliveryClinicOf', () => {
  it('takes approved or completed bookings and linked own logs only', () => {
    expect(String(deliveryClinicOf({ clinicId: CLINIC, status: 'scheduled' }))).toBe(String(CLINIC));
    expect(String(deliveryClinicOf({ clinicId: CLINIC, status: 'completed' }))).toBe(String(CLINIC));
    for (const status of ['requested', 'declined', 'cancelled', 'no-show']) expect(deliveryClinicOf({ clinicId: CLINIC, status })).toBeNull();
    expect(String(deliveryClinicOf({ linkedClinicId: CLINIC, status: 'completed' }))).toBe(String(CLINIC));
    expect(deliveryClinicOf({ linkedClinicId: CLINIC, status: 'cancelled' })).toBeNull();
    expect(deliveryClinicOf({ status: 'completed' })).toBeNull();
  });
});

describe('POST /api/medical-representatives/deliveries', () => {
  const post = (body: unknown) => record(json('http://x/api/medical-representatives/deliveries', 'POST', body));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
    visit({ clinicId: CLINIC, status: 'completed' });
    vi.mocked(ownActiveProducts).mockResolvedValue([
      { _id: PRODUCT, name: 'Amlodipine', strength: '5 mg', expiryDate: new Date('2027-03-31'), packSize: { count: 30, unit: 'tablets' } },
    ]);
    vi.mocked(loadRepProfileForVisits).mockResolvedValue({ _id: REP, firstName: 'Ana', lastName: 'Cruz', company: 'Acme Pharma', tenantIds: [] });
    vi.mocked(insertRepDelivery).mockImplementation(async (_owner, doc: any) => ({ _id: DELIVERY, ...doc }));
    vi.mocked(getClinicForReps).mockResolvedValue({ id: CLINIC, settings: { enabled: true, openToAllReps: true } } as any);
    vi.mocked(repBookingAccess).mockResolvedValue({ ok: true, via: 'individual' });
  });

  it('402 without a rep subscription, and the clinic hears nothing', async () => {
    vi.mocked(repBookingAccess).mockResolvedValue({ ok: false });
    const res = await post(BODY);
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe('SUBSCRIPTION_REQUIRED');
    expect(insertRepDelivery).not.toHaveBeenCalled();
    expect(notifyClinicOfDelivery).not.toHaveBeenCalled();
  });

  it('records the lines against the visit’s clinic, snapshots the product and tells the clinic', async () => {
    const res = await post(BODY);
    expect(res.status).toBe(200);
    const [owner, doc] = vi.mocked(insertRepDelivery).mock.calls[0] as any;
    expect(owner).toBe(OWNER);
    expect(doc).toMatchObject({ medicalRepresentativeId: REP, visitId: VISIT, clinicId: CLINIC, clinicName: 'Sunrise Clinic', repName: 'Ana Cruz', repCompany: 'Acme Pharma', kind: 'sample' });
    expect(doc.lines[0]).toMatchObject({ productId: PRODUCT, productName: 'Amlodipine', strength: '5 mg', quantity: 20, unit: 'boxes', lotNumber: 'L42', packSize: { count: 30, unit: 'tablets' } });
    // No expiry on the line: the product's.
    expect(doc.lines[0].expiryDate).toEqual(new Date('2027-03-31'));
    expect(notifyClinicOfDelivery).toHaveBeenCalledOnce();
  });

  it('409 for a visit that can’t carry a delivery', async () => {
    visit({ clinicId: CLINIC, status: 'requested' });
    const res = await post(BODY);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('VISIT_CANT_DELIVER');
    expect(insertRepDelivery).not.toHaveBeenCalled();
  });

  it('409 when the clinic no longer takes the rep (dropped them, or stopped taking reps)', async () => {
    vi.mocked(getClinicForReps).mockResolvedValue({ id: CLINIC, settings: { enabled: true, openToAllReps: false } } as any);
    const res = await post(BODY);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('VISIT_CANT_DELIVER');
    expect(insertRepDelivery).not.toHaveBeenCalled();
    expect(notifyClinicOfDelivery).not.toHaveBeenCalled();
  });

  it('400 for a product that isn’t the rep’s own active one', async () => {
    vi.mocked(ownActiveProducts).mockResolvedValue([]);
    expect(await (await post(BODY)).json()).toMatchObject({ code: 'INVALID_PRODUCTS' });
  });

  it('refuses no lines, a zero quantity and a loose date', async () => {
    expect((await post({ ...BODY, lines: [] })).status).toBe(400);
    expect((await post({ ...BODY, lines: [{ ...BODY.lines[0], quantity: 0 }] })).status).toBe(400);
    expect((await post({ ...BODY, lines: [{ ...BODY.lines[0], expiryDate: '31/03/2027' }] })).status).toBe(400);
  });
});

describe('DELETE /api/medical-representatives/deliveries/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue({ owner: OWNER } as any);
  });

  it('cancels a pending delivery and keeps an answered one', async () => {
    vi.mocked(cancelRepDelivery).mockResolvedValueOnce('cancelled');
    expect((await cancel(json('http://x', 'DELETE'), ctx(DELIVERY))).status).toBe(200);
    expect(cancelRepDelivery).toHaveBeenCalledWith(OWNER, DELIVERY);
    vi.mocked(cancelRepDelivery).mockResolvedValueOnce('closed');
    const res = await cancel(json('http://x', 'DELETE'), ctx(DELIVERY));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('DELIVERY_CLOSED');
    vi.mocked(cancelRepDelivery).mockResolvedValueOnce('missing');
    expect((await cancel(json('http://x', 'DELETE'), ctx(DELIVERY))).status).toBe(404);
  });
});

describe('PATCH /api/rep-deliveries/[id]', () => {
  const ITEM = '507f1f77bcf86cd799439099';
  const LINES = [
    { productId: PRODUCT, productName: 'Amlodipine', strength: '5 mg', quantity: 20, unit: 'Boxes', lotNumber: 'L42', expiryDate: new Date('2027-03-31') },
    { productId: '507f1f77bcf86cd7994390e2', productName: 'Losartan', quantity: 10, unit: 'boxes' },
  ];
  const patch = (body: unknown) => answer(json('http://x/api/rep-deliveries/' + DELIVERY, 'PATCH', body), ctx(DELIVERY));
  const restockCall = () => vi.mocked(applyStockChange).mock.calls[0][0];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireTenantSession).mockResolvedValue({ session: { userId: ADMIN }, tenantId: CLINIC } as any);
    vi.mocked(clinicDeliveryState).mockResolvedValue({ status: 'pending', lines: LINES });
    vi.mocked(answerClinicDelivery).mockResolvedValue({
      _id: DELIVERY,
      userId: USER,
      clinicName: 'Sunrise Clinic',
      repName: 'Ana Cruz',
      repCompany: 'Acme Pharma',
      kind: 'delivery',
      lines: LINES,
    });
    vi.mocked(getInventoryRow).mockResolvedValue({ quantity: 12 } as any);
    vi.mocked(applyStockChange).mockResolvedValue({ ok: true, item: {} as any, restocking: true, discarding: false });
    vi.mocked(createInventoryItem).mockResolvedValue({ ok: true, item: { _id: ITEM } as any });
  });

  it('receives into an existing item, converting boxes to tablets, and remembers the choice', async () => {
    const res = await patch({
      action: 'receive',
      lines: [
        { receivedQuantity: 18, unitsPerPack: 30, stock: { itemId: ITEM } },
        { receivedQuantity: 10, stock: 'none' },
      ],
    });
    expect(res.status).toBe(200);
    const [clinic, id, set, received] = vi.mocked(answerClinicDelivery).mock.calls[0];
    expect([clinic, id]).toEqual([CLINIC, DELIVERY]);
    expect(set).toMatchObject({ status: 'received', respondedBy: ADMIN });
    expect(received).toEqual([18, 10]);

    expect(applyStockChange).toHaveBeenCalledOnce();
    expect(restockCall().current).toEqual({ quantity: 12 });
    expect(restockCall().input).toMatchObject({
      delta: 540,
      kind: 'restock',
      discardExpired: true,
      batchExpiry: new Date('2027-03-31'),
      ledger: { supplier: 'Acme Pharma' },
      reference: `Rep delivery ${DELIVERY} · lot L42`,
    });
    // The item's own supplier and cost are left alone.
    expect(restockCall().input.fields).toEqual({});

    expect(vi.mocked(upsertStockLink).mock.calls[0]).toEqual([
      CLINIC,
      { productId: PRODUCT, deliveryUnit: 'boxes', inventoryItemId: ITEM, unitsPerPack: 30, updatedBy: ADMIN },
    ]);
    expect(vi.mocked(setDeliveryLineStock).mock.calls[0]).toEqual([DELIVERY, [{ position: 0, inventoryItemId: ITEM, unitsPerPack: 30, stockQuantity: 540 }]]);
    expect(requirePermission).toHaveBeenCalledWith(expect.anything(), 'inventory', 'write');
    expect(notifyRepOfDelivery).toHaveBeenCalledWith(expect.anything(), 'received', undefined);
  });

  it('adds a new item the way /inventory/new does, then restocks it', async () => {
    await patch({
      action: 'receive',
      lines: [
        { receivedQuantity: 20, unitsPerPack: 30, stock: { create: { name: 'Amlodipine 5 mg tablet', unit: 'tablets', medicineId: ITEM, reorderLevel: 60 } } },
        { receivedQuantity: 10, stock: 'none' },
      ],
    });
    expect(vi.mocked(createInventoryItem).mock.calls[0][2]).toEqual({
      name: 'Amlodipine 5 mg tablet',
      unit: 'tablets',
      medicineId: ITEM,
      reorderLevel: 60,
      category: 'medicine',
      quantity: 0,
    });
    expect(restockCall().current).toEqual({ quantity: 0 });
    expect(restockCall().input.delta).toBe(600);
  });

  it('reads the stock again once when it moved meanwhile', async () => {
    vi.mocked(applyStockChange).mockResolvedValueOnce({ ok: false, reason: 'changed' });
    const res = await patch({ action: 'receive', lines: [{ receivedQuantity: 1, stock: { itemId: ITEM } }, { receivedQuantity: 1, stock: 'none' }] });
    expect(applyStockChange).toHaveBeenCalledTimes(2);
    expect((await res.json()).stockProblems).toBeUndefined();
  });

  it('refuses more stock than an item can hold before anything is written', async () => {
    const res = await patch({
      action: 'receive',
      lines: [
        { receivedQuantity: 100000, unitsPerPack: 100000, stock: { itemId: ITEM } },
        { receivedQuantity: 10, stock: 'none' },
      ],
    });
    expect(res.status).toBe(400);
    expect(answerClinicDelivery).not.toHaveBeenCalled();
    expect(applyStockChange).not.toHaveBeenCalled();
  });

  it('receives as recorded without touching stock when lines are left out', async () => {
    await patch({ action: 'receive' });
    expect(vi.mocked(answerClinicDelivery).mock.calls[0][3]).toEqual([20, 10]);
    expect(applyStockChange).not.toHaveBeenCalled();
    expect(requirePermission).not.toHaveBeenCalled();
  });

  it('rejects with a note for the rep', async () => {
    await patch({ action: 'reject', note: 'Not ordered' });
    expect(vi.mocked(answerClinicDelivery).mock.calls[0][2]).toMatchObject({ status: 'rejected', clinicNote: 'Not ordered' });
    expect(vi.mocked(answerClinicDelivery).mock.calls[0][3]).toBeNull();
    expect(notifyRepOfDelivery).toHaveBeenCalledWith(expect.anything(), 'rejected', 'Not ordered');
  });

  it('409 once answered, also when a second admin got there first', async () => {
    vi.mocked(clinicDeliveryState).mockResolvedValueOnce({ status: 'received', lines: LINES });
    expect((await (await patch({ action: 'receive' })).json()).code).toBe('DELIVERY_CLOSED');
    vi.mocked(answerClinicDelivery).mockResolvedValueOnce(null);
    expect((await (await patch({ action: 'receive' })).json()).code).toBe('DELIVERY_CLOSED');
    expect(applyStockChange).not.toHaveBeenCalled();
  });

  it('needs one entry per line, a whole conversion, and inventory write to touch stock', async () => {
    expect((await patch({ action: 'receive', lines: [{ receivedQuantity: 1, stock: 'none' }] })).status).toBe(400);
    expect((await patch({ action: 'receive', lines: [{ receivedQuantity: 1, unitsPerPack: 0 }, { receivedQuantity: 1 }] })).status).toBe(400);
    vi.mocked(requirePermission).mockResolvedValueOnce(new Response(null, { status: 403 }) as any);
    expect((await patch({ action: 'receive', lines: [{ receivedQuantity: 1, stock: { itemId: ITEM } }, { receivedQuantity: 1 }] })).status).toBe(403);
  });

  it('lists lines that couldn’t go into stock without undoing the receipt', async () => {
    vi.mocked(getInventoryRow).mockResolvedValueOnce(null);
    vi.mocked(createInventoryItem).mockResolvedValueOnce({ ok: false, status: 400, error: 'Invalid medicine selected. Please select a medicine from this clinic.' });
    const res = await patch({
      action: 'receive',
      lines: [
        { receivedQuantity: 20, stock: { itemId: ITEM } },
        { receivedQuantity: 10, stock: { create: { name: 'Losartan', unit: 'boxes', medicineId: ITEM } } },
      ],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).stockProblems).toEqual([
      { line: 0, error: 'That stock item no longer exists.' },
      { line: 1, error: 'Invalid medicine selected. Please select a medicine from this clinic.' },
    ]);
    expect(upsertStockLink).not.toHaveBeenCalled();
  });
});
