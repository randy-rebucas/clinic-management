import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: async (fn: () => unknown) => { await fn(); },
}));
vi.mock('@/app/lib/dal', () => ({ verifySession: vi.fn() }));
vi.mock('@/lib/tenant', () => ({ getTenantContext: vi.fn().mockResolvedValue({ tenantId: null }) }));
vi.mock('@/app/lib/auth-helpers', () => ({ requirePermission: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/data/appointments', () => ({ patientAtClinic: vi.fn() }));
vi.mock('@/lib/data/visits', () => ({ visitExists: vi.fn() }));
vi.mock('@/lib/data/users', () => ({ findTenantAccount: vi.fn() }));
vi.mock('@/lib/data/lab-results', () => ({
  LabInputError: class extends Error {},
  createLabTests: vi.fn(),
  nextLabRequestCode: vi.fn(async () => 'LAB-000042'),
  // Rows come back as the API docs the route returns.
  labDocs: vi.fn(async (rows: any[]) => rows.map((r) => ({ _id: r.id, requestCode: r.requestCode, request: { testType: r.requestTestType } }))),
  populateLabs: vi.fn(async (_t: string, docs: unknown[]) => docs),
  listLabs: vi.fn(),
  listLabOrders: vi.fn(),
  labFields: vi.fn(),
}));
vi.mock('@/lib/automations/lab-notifications', () => ({ notifyLabStaffOfRequest: vi.fn() }));

import { verifySession } from '@/app/lib/dal';
import { patientAtClinic } from '@/lib/data/appointments';
import { visitExists } from '@/lib/data/visits';
import { createLabTests, type NewLabTest } from '@/lib/data/lab-results';
import { notifyLabStaffOfRequest } from '@/lib/automations/lab-notifications';
import { POST } from '@/app/api/lab-results/route';
import { orderRequestCodes } from '@/lib/lab-result-schema';

const TENANT = '507f1f77bcf86cd799439011';
const PATIENT = '507f1f77bcf86cd799439022';
const VISIT = '507f1f77bcf86cd799439044';

/** createLabTests echoes the tests as rows, in the order given. */
function stubWrites() {
  let given: NewLabTest[] = [];
  vi.mocked(createLabTests).mockImplementation(async (_t, tests) => {
    given = tests;
    return tests.map((t, i) => ({ id: `id${i}`, requestCode: t.requestCode, requestTestType: t.request.testType, requestUrgency: t.request.urgency ?? 'routine', status: t.status ?? 'ordered' })) as any;
  });
  return () => given;
}

const post = async (body: unknown) => {
  const res = await POST(new NextRequest('http://localhost/api/lab-results', { method: 'POST', body: JSON.stringify(body) }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { status: res.status, json: await res.json() };
};

describe('POST /api/lab-results: lab orders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifySession).mockResolvedValue({ userId: '507f1f77bcf86cd799439099', email: 'a@b.c', role: 'doctor', tenantId: TENANT } as any);
    vi.mocked(patientAtClinic).mockResolvedValue(true);
    vi.mocked(visitExists).mockResolvedValue(true);
  });

  it('saves the tests of one order together under one order code', async () => {
    const inserted = stubWrites();
    const { status, json } = await post({
      patient: PATIENT,
      visit: VISIT,
      status: 'ordered',
      request: { urgency: 'stat', fastingRequired: true },
      tests: [{ testType: 'CBC' }, { testType: 'Urinalysis' }, { testType: 'FBS', testCode: '1558-6' }],
    });

    expect(status).toBe(201);
    expect(json.orderCode).toBe('LAB-000042');
    expect(createLabTests).toHaveBeenCalledTimes(1);
    const docs = inserted();
    expect(docs.map((d) => d.requestCode)).toEqual(['LAB-000042-1', 'LAB-000042-2', 'LAB-000042-3']);
    expect(docs.every((d) => d.orderCode === 'LAB-000042')).toBe(true);
    expect(docs[2].request).toMatchObject({ testType: 'FBS', testCode: '1558-6', urgency: 'stat', fastingRequired: true });
    // Returned in the order the tests were entered.
    expect(json.data.map((d: any) => d.request.testType)).toEqual(['CBC', 'Urinalysis', 'FBS']);
    // For the visit (createLabTests links them), and one alert to the lab for the whole order.
    expect(docs.every((d) => d.visitId === VISIT)).toBe(true);
    expect(notifyLabStaffOfRequest).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyLabStaffOfRequest).mock.calls[0][0]).toMatchObject({ orderCode: 'LAB-000042', urgency: 'stat' });
    expect(vi.mocked(notifyLabStaffOfRequest).mock.calls[0][0].tests).toHaveLength(3);
  });

  it('gives a single test its order code as its request code', async () => {
    const inserted = stubWrites();
    const { status, json } = await post({ patient: PATIENT, request: { testType: 'CBC' } });
    expect(status).toBe(201);
    expect(inserted()[0]).toMatchObject({ requestCode: 'LAB-000042', orderCode: 'LAB-000042' });
    expect(json.data.requestCode).toBe('LAB-000042');
  });

  it('refuses the same test twice on one order', async () => {
    stubWrites();
    const { status } = await post({ patient: PATIENT, tests: [{ testType: 'CBC' }, { testType: 'cbc' }] });
    expect(status).toBe(400);
    expect(createLabTests).not.toHaveBeenCalled();
  });

  it('places nothing for a patient of another clinic', async () => {
    stubWrites();
    vi.mocked(patientAtClinic).mockResolvedValue(false);
    const { status } = await post({ patient: PATIENT, tests: [{ testType: 'CBC' }, { testType: 'FBS' }] });
    expect(status).toBe(400);
    expect(createLabTests).not.toHaveBeenCalled();
  });

  it('fails the whole order when the save fails (one transaction) and alerts no one', async () => {
    vi.mocked(createLabTests).mockRejectedValue(new Error('unique violation'));
    const { status } = await post({ patient: PATIENT, tests: [{ testType: 'CBC' }, { testType: 'FBS' }] });
    expect(status).toBe(500);
    expect(notifyLabStaffOfRequest).not.toHaveBeenCalled();
  });
});

describe('orderRequestCodes', () => {
  it('uses the order code alone for one test and suffixes several', () => {
    expect(orderRequestCodes('LAB-000007', 1)).toEqual(['LAB-000007']);
    expect(orderRequestCodes('LAB-000007', 2)).toEqual(['LAB-000007-1', 'LAB-000007-2']);
  });
});
