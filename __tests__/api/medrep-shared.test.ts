import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/reps', () => ({
  getClinicRep: vi.fn(),
  updateRep: vi.fn(),
  setRepUserStatus: vi.fn(),
  userEmailTaken: vi.fn(async () => false),
  repEmailTaken: vi.fn(async () => false),
  removeRepFromClinic: vi.fn(),
}));
vi.mock('@/app/lib/auth-helpers', () => ({ isAdmin: () => true, refuseAccess: vi.fn() }));
vi.mock('@/app/lib/dal', () => ({ revokeUserSessions: vi.fn() }));
vi.mock('@/lib/api/tenant-session', () => ({
  requireTenantSession: vi.fn(),
  isTenantSessionError: () => false,
  isValidId: () => true,
}));

import { getClinicRep, removeRepFromClinic, setRepUserStatus, updateRep, type RepDoc } from '@/lib/data/reps';
import { revokeUserSessions } from '@/app/lib/dal';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { DELETE, GET, PUT } from '@/app/api/medical-representatives/[id]/route';
import { changedRepDetails, hideOtherClinicsNotes } from '@/app/api/medical-representatives/_lib/shared-rep';

const CLINIC_A = '64b000000000000000000c0a';
const CLINIC_B = '64b000000000000000000c0b';
const REP = '64b000000000000000000a01';
const USER = '64b000000000000000000b01';

function storedRep(overrides: Record<string, unknown> = {}) {
  const rep: any = {
    _id: REP,
    tenantIds: [CLINIC_A, CLINIC_B],
    userId: { _id: USER, name: 'Ana Cruz', email: 'rep@example.com', status: 'active' },
    email: 'rep@example.com',
    firstName: 'Ana',
    lastName: 'Cruz',
    phone: '0917',
    company: 'Pharma',
    territory: 'Cebu, Bohol',
    products: ['Drug A'],
    notes: 'Clinic B says: slow to pay',
    status: 'active',
    isActivated: true,
    paymentStatus: 'completed',
    availability: [],
    ...overrides,
  };
  return rep;
}

/** The clinic's rep as stored; after a save, the same rep with the saved changes. */
function stored(rep: Record<string, any>) {
  vi.mocked(getClinicRep).mockReset();
  vi.mocked(getClinicRep)
    .mockResolvedValueOnce(rep as RepDoc)
    .mockImplementation(async () => {
      const changes = vi.mocked(updateRep).mock.calls.at(-1)?.[1] ?? {};
      const saved = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
      return { ...rep, ...saved } as RepDoc;
    });
}

const put = (body: Record<string, unknown>) =>
  PUT(new NextRequest(`http://localhost/api/medical-representatives/${REP}`, { method: 'PUT', body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: REP }),
  });

/** What the edit form sends when nothing was changed. */
const unchangedForm = {
  firstName: 'Ana',
  lastName: 'Cruz',
  email: 'rep@example.com',
  phone: '0917',
  company: { name: 'Pharma' },
  territory: ['Cebu', 'Bohol'],
  products: ['Drug A'],
  status: 'active',
};

describe('PUT /api/medical-representatives/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireTenantSession).mockResolvedValue({
      session: { role: 'admin' },
      tenantId: CLINIC_A,
    } as any);
  });

  it.each(['inactive', 'on-leave'])('one clinic cannot set a shared rep to %s', async (status) => {
    stored(storedRep());
    const res = await put({ status });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'REP_ACCOUNT', fields: ['status'] });
    expect(updateRep).not.toHaveBeenCalled();
    expect(setRepUserStatus).not.toHaveBeenCalled();
    expect(revokeUserSessions).not.toHaveBeenCalled();
  });

  it('one clinic cannot overwrite the details or notes of a shared rep', async () => {
    stored(storedRep());
    const res = await put({ firstName: 'Changed', products: ['Other'], notes: 'mine' });
    expect(res.status).toBe(403);
    expect((await res.json()).fields.sort()).toEqual(['firstName', 'notes', 'products']);
    expect(updateRep).not.toHaveBeenCalled();
  });

  it('saving the form unchanged still works for a shared rep, and shows no notes', async () => {
    stored(storedRep());
    const res = await put(unchangedForm);
    expect(res.status).toBe(200);
    expect((await res.json()).data).not.toHaveProperty('notes');
  });

  it('an activated rep at this clinic only owns their account', async () => {
    for (const [body, field] of [[{ status: 'inactive' }, 'status'], [{ email: 'new@example.com' }, 'email'], [{ firstName: 'New' }, 'firstName']] as const) {
      stored(storedRep({ tenantIds: [CLINIC_A] }));
      const res = await put(body);
      expect(res.status).toBe(403);
      expect((await res.json()).fields).toEqual([field]);
    }
    expect(updateRep).not.toHaveBeenCalled();
    expect(setRepUserStatus).not.toHaveBeenCalled();
    expect(revokeUserSessions).not.toHaveBeenCalled();
  });

  // `notes` was never a field of the Mongo rep model (strict mode dropped it), so it isn't stored.
  it('notes are not refused at the only clinic of an activated rep', async () => {
    stored(storedRep({ tenantIds: [CLINIC_A] }));
    const res = await put({ notes: 'our note' });
    expect(res.status).toBe(200);
    expect(vi.mocked(updateRep).mock.calls[0][1]).not.toHaveProperty('notes');
  });

  it('an activated rep switched off earlier can be restored, shared or not', async () => {
    for (const tenantIds of [[CLINIC_A], [CLINIC_A, CLINIC_B]]) {
      vi.mocked(setRepUserStatus).mockClear();
      vi.mocked(updateRep).mockClear();
      stored(storedRep({ tenantIds, status: 'inactive' }));
      expect((await put({ status: 'active' })).status).toBe(200);
      expect(vi.mocked(updateRep).mock.calls[0]).toEqual([REP, expect.objectContaining({ status: 'active' })]);
      expect(setRepUserStatus).toHaveBeenCalledWith(USER, 'active');
    }
  });

  it('a rep the clinic set up, not yet activated, can still be edited and deactivated here', async () => {
    stored(storedRep({ tenantIds: [CLINIC_A], isActivated: false }));
    const res = await put({ status: 'inactive' });
    expect(res.status).toBe(200);
    expect(setRepUserStatus).toHaveBeenCalledWith(USER, 'inactive');
    expect(revokeUserSessions).toHaveBeenCalledWith(USER);
  });
});

describe('DELETE /api/medical-representatives/[id]', () => {
  const remove = () =>
    DELETE(new NextRequest(`http://localhost/api/medical-representatives/${REP}`, { method: 'DELETE' }), {
      params: Promise.resolve({ id: REP }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireTenantSession).mockResolvedValue({ session: { role: 'admin' }, tenantId: CLINIC_A } as any);
  });

  // Which profiles are switched off is decided in removeRepFromClinic (reps.int.test.ts).
  it('a rep whose profile stays on keeps their sign-in', async () => {
    vi.mocked(removeRepFromClinic).mockResolvedValue({ deactivatedUserId: null });
    expect((await remove()).status).toBe(200);
    expect(removeRepFromClinic).toHaveBeenCalledWith(CLINIC_A, REP);
    expect(revokeUserSessions).not.toHaveBeenCalled();
  });

  it('a never-activated profile that ended with its last clinic loses its sessions', async () => {
    vi.mocked(removeRepFromClinic).mockResolvedValue({ deactivatedUserId: USER });
    expect((await remove()).status).toBe(200);
    expect(revokeUserSessions).toHaveBeenCalledWith(USER);
  });

  it('404 for a rep that isn’t the clinic’s', async () => {
    vi.mocked(removeRepFromClinic).mockResolvedValue(null);
    expect((await remove()).status).toBe(404);
  });
});

describe('GET /api/medical-representatives/[id]', () => {
  const get = () => GET(new NextRequest(`http://localhost/api/medical-representatives/${REP}`), { params: Promise.resolve({ id: REP }) });
  const found = (value: unknown) => vi.mocked(getClinicRep).mockResolvedValue(value as any);

  beforeEach(() => {
    vi.mocked(requireTenantSession).mockResolvedValue({ tenantId: CLINIC_A } as any);
  });

  it('hides notes on a shared rep, and keeps them at the only clinic', async () => {
    found({ tenantIds: [CLINIC_A, CLINIC_B], notes: 'private' });
    expect((await (await get()).json()).data).not.toHaveProperty('notes');
    found({ tenantIds: [CLINIC_A], notes: 'private' });
    expect((await (await get()).json()).data.notes).toBe('private');
  });
});

describe('changedRepDetails', () => {
  it('treats a missing stored value and an empty input as no change', () => {
    expect(changedRepDetails({}, { notes: '', company: '' })).toEqual([]);
  });

  it('ignores fields the request left out', () => {
    expect(changedRepDetails({ firstName: 'Ana' }, {})).toEqual([]);
  });

  it('spots availability changes, reading a missing isAvailable as available', () => {
    const slot = { dayOfWeek: 1, startTime: '09:00', endTime: '10:00' };
    expect(changedRepDetails({ availability: [slot] }, { availability: [{ ...slot, isAvailable: true }] })).toEqual([]);
    expect(changedRepDetails({ availability: [slot] }, { availability: [{ ...slot, endTime: '11:00' }] })).toEqual(['availability']);
  });
});

describe('hideOtherClinicsNotes', () => {
  it('compares clinic ids by value', () => {
    expect(hideOtherClinicsNotes({ tenantIds: [CLINIC_A], notes: 'n' }, CLINIC_A).notes).toBe('n');
  });
});
