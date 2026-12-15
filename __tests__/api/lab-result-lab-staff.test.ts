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
vi.mock('@/lib/audit', () => ({ logRecordOpened: vi.fn() }));
vi.mock('@/lib/data/appointments', () => ({ patientAtClinic: vi.fn() }));
vi.mock('@/lib/data/visits', () => ({ visitExists: vi.fn() }));
vi.mock('@/lib/data/users', () => ({ findTenantAccount: vi.fn() }));
vi.mock('@/lib/data/lab-results', () => ({
  LabInputError: class extends Error {},
  getLab: vi.fn(),
  getLabRow: vi.fn(),
  labDocs: vi.fn(async (rows: any[]) => rows.map((r) => ({ _id: r.id, ...r }))),
  labHistory: vi.fn(),
  orderTests: vi.fn(),
  populateLabs: vi.fn(async (_t: string, docs: unknown[]) => docs),
  updateLab: vi.fn(),
}));
vi.mock('@/lib/automations/lab-notifications', () => ({
  sendLabResultNotification: vi.fn().mockResolvedValue({ success: true, sent: true }),
  notifyDoctorToReview: vi.fn(),
  sendResultsInNotice: vi.fn().mockResolvedValue({ sent: false, tests: 0 }),
  RESULTS_IN_SETTLE_MS: 0,
}));

import { verifySession } from '@/app/lib/dal';
import { getLabRow, updateLab } from '@/lib/data/lab-results';
import { sendLabResultNotification, notifyDoctorToReview } from '@/lib/automations/lab-notifications';
import { PUT } from '@/app/api/lab-results/[id]/route';

const TENANT = '507f1f77bcf86cd799439011';
const LAB_ID = '507f1f77bcf86cd799439033';

const as = (role: string) =>
  vi.mocked(verifySession).mockResolvedValue({ userId: '507f1f77bcf86cd799439099', email: 'a@b.c', role, tenantId: TENANT } as any);
const existing = (status: string) => vi.mocked(getLabRow).mockResolvedValue({ id: LAB_ID, status } as any);
const call = async (body: unknown) => {
  const res = await PUT(new NextRequest(`http://localhost/api/lab-results/${LAB_ID}`, { method: 'PUT', body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: LAB_ID }),
  });
  // Let the work handed to after() finish.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return res;
};

function saved(fields: Record<string, unknown> = {}) {
  const row: any = { id: LAB_ID, orderedById: '507f1f77bcf86cd799439055', requestTestType: 'CBC', notificationSent: false, ...fields };
  vi.mocked(updateLab).mockResolvedValue(row);
  return row;
}
/** The changes the route asked updateLab to make. */
const changes = () => vi.mocked(updateLab).mock.calls[0][2];

describe('PUT /api/lab-results/[id]: lab staff and review', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses lab staff cancelling a request', async () => {
    as('medical-technologist');
    existing('ordered');
    expect((await call({ status: 'cancelled' })).status).toBe(403);
    expect(updateLab).not.toHaveBeenCalled();
  });

  it('refuses lab staff reopening a completed result', async () => {
    as('medical-technologist');
    existing('completed');
    expect((await call({ status: 'ordered' })).status).toBe(403);
  });

  it('refuses lab staff changing a reviewed result', async () => {
    as('medical-technologist');
    existing('reviewed');
    expect((await call({ results: { k: '5.9' } })).status).toBe(403);
  });

  it('holds a lab-completed result for review and asks the doctor', async () => {
    as('medical-technologist');
    existing('in-progress');
    saved({ status: 'completed', awaitingReview: true });
    expect((await call({ status: 'completed', results: { k: '3.2' } })).status).toBe(200);
    expect(changes().awaitingReview).toBe(true);
    expect(notifyDoctorToReview).toHaveBeenCalled();
    expect(sendLabResultNotification).not.toHaveBeenCalled();
  });

  it('tells the patient when the doctor reviews it', async () => {
    as('doctor');
    existing('completed');
    saved({ status: 'reviewed' });
    expect((await call({ status: 'reviewed' })).status).toBe(200);
    expect(changes().unset).toEqual(['awaitingReview']);
    expect(sendLabResultNotification).toHaveBeenCalled();
  });

  it('undoes the review when a reviewed result is changed', async () => {
    as('doctor');
    existing('reviewed');
    saved({ status: 'completed' });
    expect((await call({ results: { k: '5.9' } })).status).toBe(200);
    expect(changes().status).toBe('completed');
    expect(changes().unset).toEqual(['reviewedBy', 'reviewedAt']);
  });

  it('still tells the patient straight away when a clinician completes it', async () => {
    as('doctor');
    existing('in-progress');
    saved({ status: 'completed' });
    await call({ status: 'completed', results: { k: '3.2' } });
    expect(sendLabResultNotification).toHaveBeenCalled();
    expect(notifyDoctorToReview).not.toHaveBeenCalled();
  });
});
