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
}));
vi.mock('@/lib/rep-visits', async (orig) => ({ ...(await orig<typeof import('@/lib/rep-visits')>()), getClinicForReps: vi.fn() }));
vi.mock('@/lib/rep-access', () => ({
  notifyClinicOfAccessRequest: vi.fn(),
  notifyRepOfAccessAnswer: vi.fn(),
  notifyRepAddedByClinic: vi.fn(),
  notifyClinicRepLeft: vi.fn(),
}));
vi.mock('@/lib/data/reps', () => ({
  accessRequestExists: vi.fn(),
  createAccessRequest: vi.fn(),
  cancelAccessRequest: vi.fn(),
  answerAccessRequest: vi.fn(),
  approvePendingAccessRequests: vi.fn(),
  findRepByEmail: vi.fn(),
  linkRepToClinic: vi.fn(),
  getClinicRep: vi.fn(),
  userEmailTaken: vi.fn(),
  createRep: vi.fn(),
  listClinicReps: vi.fn(),
  sponsoringRepId: vi.fn(),
}));

import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { loadRepProfileForVisits } from '@/app/api/medical-representatives/_lib/rep-visit-input';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { getClinicForReps } from '@/lib/rep-visits';
import { notifyClinicOfAccessRequest, notifyRepAddedByClinic, notifyRepOfAccessAnswer } from '@/lib/rep-access';
import {
  accessRequestExists,
  answerAccessRequest,
  approvePendingAccessRequests,
  cancelAccessRequest,
  createAccessRequest,
  createRep,
  findRepByEmail,
  getClinicRep,
  linkRepToClinic,
  userEmailTaken,
} from '@/lib/data/reps';
import { POST as requestAccess, DELETE as withdraw } from '@/app/api/medical-representatives/clinics/[id]/access/route';
import { PATCH as answer } from '@/app/api/rep-access-requests/[id]/route';
import { POST as addRep } from '@/app/api/medical-representatives/route';

const USER = '507f1f77bcf86cd7994390aa';
const CLINIC = '507f1f77bcf86cd7994390cc';
const REP = '507f1f77bcf86cd7994390bb';
const REQ = '507f1f77bcf86cd7994390ff';
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (method: string, body?: unknown) => new NextRequest('http://x', { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe('POST /api/medical-representatives/clinics/[id]/access', () => {
  const ask = (body: unknown = {}) => requestAccess(req('POST', body), ctx(CLINIC));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue({ owner: { userId: USER, tenantId: null } } as any);
    vi.mocked(getClinicForReps).mockResolvedValue({ id: CLINIC, name: 'Sunrise', settings: { enabled: true, openToAllReps: false } } as any);
    vi.mocked(loadRepProfileForVisits).mockResolvedValue({ _id: REP, firstName: 'Ana', lastName: 'Cruz', company: 'Acme Pharma', tenantIds: [] } as any);
    vi.mocked(accessRequestExists).mockResolvedValue(false);
    vi.mocked(createAccessRequest).mockImplementation(async (doc: any) => ({ id: REQ, ...doc }));
  });

  it('sends a request with the rep’s message and tells the clinic', async () => {
    const res = await ask({ message: 'New hypertension line' });
    expect(res.status).toBe(200);
    expect(vi.mocked(createAccessRequest).mock.calls[0][0]).toMatchObject({ tenantId: CLINIC, repId: REP, userId: USER, repName: 'Ana Cruz', message: 'New hypertension line' });
    expect(notifyClinicOfAccessRequest).toHaveBeenCalledWith(CLINIC, REQ, { name: 'Ana Cruz', company: 'Acme Pharma' }, 'New hypertension line');
  });

  it('refuses when already linked, when open to all, when waiting, and soon after a decline', async () => {
    vi.mocked(loadRepProfileForVisits).mockResolvedValueOnce({ _id: REP, firstName: 'A', lastName: 'C', tenantIds: [CLINIC] } as any);
    expect((await (await ask()).json()).code).toBe('ALREADY_LINKED');
    vi.mocked(getClinicForReps).mockResolvedValueOnce({ id: CLINIC, settings: { enabled: true, openToAllReps: true } } as any);
    expect((await (await ask()).json()).code).toBe('OPEN_CLINIC');
    vi.mocked(accessRequestExists).mockResolvedValueOnce(true);
    expect((await (await ask()).json()).code).toBe('ALREADY_REQUESTED');
    vi.mocked(accessRequestExists).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await (await ask()).json()).code).toBe('RECENTLY_DECLINED');
    expect(vi.mocked(accessRequestExists).mock.calls.at(-1)).toEqual([CLINIC, REP, 'declined', expect.any(Date)]);
    expect(createAccessRequest).not.toHaveBeenCalled();
  });

  it('404 for a clinic not taking rep visits', async () => {
    vi.mocked(getClinicForReps).mockResolvedValueOnce({ id: CLINIC, settings: { enabled: false, openToAllReps: false } } as any);
    expect((await ask()).status).toBe(404);
  });

  it('a double tap lands once', async () => {
    vi.mocked(createAccessRequest).mockResolvedValueOnce(null);
    expect((await (await ask()).json()).code).toBe('ALREADY_REQUESTED');
  });

  it('withdraws a waiting request', async () => {
    vi.mocked(cancelAccessRequest).mockResolvedValueOnce(true);
    expect((await withdraw(req('DELETE'), ctx(CLINIC))).status).toBe(200);
    expect(cancelAccessRequest).toHaveBeenCalledWith(CLINIC, USER);
    vi.mocked(cancelAccessRequest).mockResolvedValueOnce(false);
    expect((await withdraw(req('DELETE'), ctx(CLINIC))).status).toBe(404);
  });
});

describe('PATCH /api/rep-access-requests/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireTenantSession).mockResolvedValue({ session: { userId: 'admin' }, tenantId: CLINIC } as any);
  });

  it('approve adds the rep to the clinic and tells them', async () => {
    vi.mocked(answerAccessRequest).mockResolvedValueOnce({ ok: true, repId: REP });
    const res = await answer(req('PATCH', { action: 'approve' }), ctx(REQ));
    expect(res.status).toBe(200);
    expect(answerAccessRequest).toHaveBeenCalledWith(CLINIC, REQ, 'approve', 'admin', undefined);
    expect(notifyRepOfAccessAnswer).toHaveBeenCalledWith(REP, CLINIC, true, undefined);
  });

  it('decline leaves the rep out', async () => {
    vi.mocked(answerAccessRequest).mockResolvedValueOnce({ ok: true, repId: REP });
    await answer(req('PATCH', { action: 'decline', note: 'Not now' }), ctx(REQ));
    expect(answerAccessRequest).toHaveBeenCalledWith(CLINIC, REQ, 'decline', 'admin', 'Not now');
    expect(notifyRepOfAccessAnswer).toHaveBeenCalledWith(REP, CLINIC, false, 'Not now');
  });

  it('409 once answered', async () => {
    vi.mocked(answerAccessRequest).mockResolvedValueOnce({ ok: false, reason: 'closed' });
    expect((await (await answer(req('PATCH', { action: 'approve' }), ctx(REQ))).json()).code).toBe('REQUEST_CLOSED');
    vi.mocked(answerAccessRequest).mockResolvedValueOnce({ ok: false, reason: 'missing' });
    expect((await answer(req('PATCH', { action: 'approve' }), ctx(REQ))).status).toBe(404);
  });
});

describe('POST /api/medical-representatives (clinic adds a rep)', () => {
  const BODY = { firstName: 'Ana', lastName: 'Cruz', email: 'ana@acme.test', phone: '09171234567' };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireTenantSession).mockResolvedValue({ session: { userId: 'admin' }, tenantId: CLINIC } as any);
  });

  it('links a rep who already has an account instead of refusing, and tells them', async () => {
    const OTHER = '507f1f77bcf86cd7994390dd';
    vi.mocked(findRepByEmail).mockResolvedValueOnce({ id: REP, tenantIds: [OTHER] });
    // The stored profile carries other clinics' notes and the rep's own account fields.
    const stored = {
      _id: REP,
      tenantIds: [OTHER, CLINIC],
      notes: 'Another clinic wrote this',
      internalNotes: 'private',
      paymentAmount: 499,
      subscription: { plan: 'pro' },
      teamInvite: { teamId: 'x' },
    };
    vi.mocked(getClinicRep).mockResolvedValueOnce(stored);
    const res = await addRep(req('POST', BODY));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.linked).toBe(true);
    expect(json.data).toEqual({ _id: REP, sharedWithOtherClinics: true });
    expect(linkRepToClinic).toHaveBeenCalledWith(REP, CLINIC);
    expect(approvePendingAccessRequests).toHaveBeenCalledWith(CLINIC, REP, 'admin');
    expect(notifyRepAddedByClinic).toHaveBeenCalledWith(REP, CLINIC);
    expect(createRep).not.toHaveBeenCalled();
  });

  it('says so when the rep is already on the list', async () => {
    vi.mocked(findRepByEmail).mockResolvedValueOnce({ id: REP, tenantIds: [CLINIC] });
    const res = await addRep(req('POST', BODY));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/already on your list/);
  });

  it('still refuses an email that belongs to a clinic staff account', async () => {
    vi.mocked(findRepByEmail).mockResolvedValueOnce(null);
    vi.mocked(userEmailTaken).mockResolvedValueOnce(true);
    expect((await addRep(req('POST', BODY))).status).toBe(400);
    expect(createRep).not.toHaveBeenCalled();
  });
});
