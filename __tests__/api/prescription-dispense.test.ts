import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/app/lib/dal', () => ({ verifySession: vi.fn() }));
vi.mock('@/lib/tenant', () => ({ getTenantContext: vi.fn().mockResolvedValue({ tenantId: null }) }));
vi.mock('@/app/lib/auth-helpers', () => ({
  requirePermission: vi.fn().mockResolvedValue(null),
  getPermissionChecker: vi.fn().mockResolvedValue(() => true),
}));
vi.mock('@/lib/data/prescriptions', () => ({ getPrescription: vi.fn(), recordDispense: vi.fn() }));
vi.mock('@/lib/data/inventory', () => ({
  stockForMedicine: vi.fn(),
  takeStock: vi.fn(),
  lockStock: vi.fn(),
  recordMovement: vi.fn(),
  alertOnTransitions: vi.fn(),
}));
// A transaction that runs its callback and remembers whether it rolled back (threw).
const txState = { rolledBack: false };
vi.mock('@/lib/db', () => ({
  getDb: () => ({
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      try {
        return await fn({});
      } catch (error) {
        txState.rolledBack = true;
        throw error;
      }
    },
  }),
}));

import { verifySession } from '@/app/lib/dal';
import { getPrescription, recordDispense } from '@/lib/data/prescriptions';
import { recordMovement, stockForMedicine, takeStock } from '@/lib/data/inventory';
import { POST } from '@/app/api/prescriptions/[id]/dispense/route';

const TENANT = '507f1f77bcf86cd799439011';
const RX_ID = '507f1f77bcf86cd799439033';
const STOCK_ID = '507f1f77bcf86cd799439044';

const call = (body: unknown) =>
  POST(new NextRequest(`http://localhost/api/prescriptions/${RX_ID}/dispense`, { method: 'POST', body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: RX_ID }),
  });

describe('POST /api/prescriptions/[id]/dispense', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifySession).mockResolvedValue({ userId: '507f1f77bcf86cd799439099', email: 'a@b.c', role: 'admin', tenantId: TENANT } as any);
    vi.mocked(getPrescription).mockResolvedValue({
      _id: RX_ID,
      status: 'active',
      medications: [{ name: 'Amoxicillin', quantity: 10 }],
      pharmacyDispenses: [],
    } as any);
    txState.rolledBack = false;
    vi.mocked(stockForMedicine).mockResolvedValue({ id: STOCK_ID, quantity: 100 });
    vi.mocked(takeStock).mockResolvedValue({ row: { id: STOCK_ID, quantity: 90, status: 'in-stock' } as any, prev: 'in-stock' });
  });

  it('adds up repeated lines for one medication before checking what remains', async () => {
    const res = await call({ items: [{ medicationIndex: 0, quantity: 10 }, { medicationIndex: 0, quantity: 10 }] });
    expect(res.status).toBe(400);
    expect(takeStock).not.toHaveBeenCalled();
  });

  it('puts the stock back when another dispense was recorded first', async () => {
    vi.mocked(recordDispense).mockResolvedValue(null);
    const res = await call({ items: [{ medicationIndex: 0, quantity: 10 }] });
    expect(res.status).toBe(409);
    // The deduction and the dispense share one transaction, which rolls back.
    expect(takeStock).toHaveBeenCalledWith(TENANT, STOCK_ID, 10, expect.anything());
    expect(txState.rolledBack).toBe(true);
    expect(recordMovement).not.toHaveBeenCalled();
    // Recorded as the first dispense (position 0), so a dispense that landed first wins.
    expect(vi.mocked(recordDispense).mock.calls[0][2]).toBe(0);
  });

  it('puts the stock back when recording the dispense fails', async () => {
    vi.mocked(recordDispense).mockRejectedValue(new Error('db down'));
    const res = await call({ items: [{ medicationIndex: 0, quantity: 5 }] });
    expect(res.status).toBe(500);
    expect(txState.rolledBack).toBe(true);
  });

  it('refuses a dispense the stock cannot cover, rolling back what was taken', async () => {
    vi.mocked(takeStock).mockResolvedValue(null);
    const res = await call({ items: [{ medicationIndex: 0, quantity: 5 }] });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/Insufficient stock for Amoxicillin/);
    expect(txState.rolledBack).toBe(true);
    expect(recordDispense).not.toHaveBeenCalled();
  });

  it('records the dispense and its ledger line against the prescription', async () => {
    vi.mocked(recordDispense).mockResolvedValue({ id: RX_ID, prescriptionCode: 'RX-000001' } as any);
    vi.mocked(getPrescription).mockResolvedValueOnce({
      _id: RX_ID,
      status: 'active',
      medications: [{ name: 'Amoxicillin', quantity: 10 }],
      pharmacyDispenses: [],
    } as any);
    const res = await call({ items: [{ medicationIndex: 0, quantity: 10 }] });
    expect(res.status).toBe(200);
    expect(vi.mocked(recordDispense).mock.calls[0][4]).toBe('dispensed');
    expect(recordMovement).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: STOCK_ID, type: 'dispense', change: -10, quantityAfter: 90, prescriptionId: RX_ID, prescriptionCode: 'RX-000001' }),
      expect.anything()
    );
    expect(txState.rolledBack).toBe(false);
  });
});
