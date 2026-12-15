import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/logger', () => ({ default: { error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/audit', () => ({ recordPatientRefused: vi.fn(), createAuditLog: vi.fn() }));
vi.mock('@/app/lib/patient-auth', async () => {
  const { NextResponse } = await import('next/server');
  return {
    verifyPatientAuth: vi.fn(),
    patientAuthError: () => NextResponse.json({ success: false, error: 'Not authenticated. Please login.' }, { status: 401 }),
  };
});
vi.mock('@/lib/data/patient-auth', () => ({ getSignInPatient: vi.fn(), loginGroupRecords: vi.fn(async () => []) }));
vi.mock('@/lib/data/patient-app-account', () => ({ patientMembershipCards: vi.fn() }));
vi.mock('@/lib/emcr/activation', () => ({ requireActiveEmcr: vi.fn(async () => null) }));

import { verifyPatientAuth } from '@/app/lib/patient-auth';
import { getSignInPatient } from '@/lib/data/patient-auth';
import { patientMembershipCards } from '@/lib/data/patient-app-account';
import { GET } from '@/app/api/patients/me/membership/route';

const PATIENT_ID = '507f1f77bcf86cd799439033';
const TENANT_A = '507f1f77bcf86cd799439011';
const TENANT_B = '507f1f77bcf86cd799439012';

const signedIn = (patient: Record<string, unknown>) =>
  vi.mocked(getSignInPatient).mockResolvedValue({ active: true, accountId: null, tenantIds: [], ...patient } as any);
const cards = (rows: unknown[]) => vi.mocked(patientMembershipCards).mockResolvedValue(rows as any);
const get = () => GET(new NextRequest('http://localhost/api/patients/me/membership'));

const goldAtA = {
  _id: '507f1f77bcf86cd799439091',
  tenantId: TENANT_A,
  clinicName: 'Clinic A',
  membershipNumber: 'MEM-000042',
  tier: 'gold',
  status: 'active',
  points: 120,
  totalPointsEarned: 200,
  totalPointsRedeemed: 80,
  discountPercentage: 15,
  benefits: ['points_earn', 'priority_booking'],
  joinDate: new Date('2026-01-10T00:00:00Z'),
  expiryDate: new Date('2099-06-01T00:00:00Z'),
  transactions: [
    { type: 'earn', points: 200, description: 'Visit', createdAt: new Date('2026-02-01T00:00:00Z') },
    { type: 'redeem', points: 80, description: 'Redeemed', createdAt: new Date('2026-03-01T00:00:00Z') },
  ],
};

describe('patient membership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient' } as any);
    signedIn({ _id: PATIENT_ID, tenantIds: [TENANT_A, TENANT_B] });
  });

  it('401 without a token', async () => {
    vi.mocked(verifyPatientAuth).mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });

  it('403 for an inactive account', async () => {
    signedIn({ _id: PATIENT_ID, active: false });
    expect((await get()).status).toBe(403);
    expect(patientMembershipCards).not.toHaveBeenCalled();
  });

  it("returns one card per clinic, only the patient's own at their clinics, best tier first", async () => {
    cards([
      { ...goldAtA, _id: '507f1f77bcf86cd799439092', tenantId: TENANT_B, clinicName: 'Clinic B', tier: 'bronze', discountPercentage: 5, transactions: [], notes: 'staff only' },
      { ...goldAtA, notes: 'staff only', referrals: ['507f1f77bcf86cd799439093'] },
    ]);
    const res = await get();
    expect(res.status).toBe(200);
    const { data } = await res.json();

    expect(patientMembershipCards).toHaveBeenCalledWith([PATIENT_ID], [TENANT_A, TENANT_B], 10);
    expect(data.map((m: any) => m.clinicName)).toEqual(['Clinic A', 'Clinic B']);
    expect(data[0]).toMatchObject({
      tenantId: TENANT_A,
      membershipNumber: 'MEM-000042',
      tier: 'gold',
      tierLabel: 'Gold',
      points: 120,
      discountPercentage: 15,
      discountActive: true,
      benefits: ['Earns points', 'Priority booking'],
    });
    // Newest points first.
    expect(data[0].history.map((h: any) => [h.type, h.points])).toEqual([['redeem', -80], ['earn', 200]]);
    expect(JSON.stringify(data)).not.toContain('staff only');
    expect(data[0]).not.toHaveProperty('referrals');
  });

  it('an expired membership gives no discount', async () => {
    cards([{ ...goldAtA, expiryDate: new Date('2025-01-01T00:00:00Z') }]);
    const { data } = await (await get()).json();
    expect(data[0]).toMatchObject({ state: 'expired', discountActive: false });
  });

  it('a session bound to one clinic sees only that clinic', async () => {
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient', tid: TENANT_B } as any);
    cards([]);
    await get();
    expect(patientMembershipCards).toHaveBeenCalledWith([PATIENT_ID], [TENANT_B], 10);
  });

  it('an empty list when there is no membership or no clinic', async () => {
    cards([]);
    expect((await (await get()).json()).data).toEqual([]);

    signedIn({ _id: PATIENT_ID, tenantIds: [] });
    vi.mocked(patientMembershipCards).mockClear();
    expect((await (await get()).json()).data).toEqual([]);
    expect(patientMembershipCards).not.toHaveBeenCalled();
  });
});
