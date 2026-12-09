import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/mongodb', () => ({ default: vi.fn() }));
vi.mock('@/models/Patient', () => ({ default: { findById: vi.fn(), find: vi.fn(), updateMany: vi.fn() } }));
vi.mock('@/models/MobileDevice', () => ({ default: {} }));
vi.mock('@/app/lib/dal', () => ({}));
vi.mock('@/app/lib/refresh-tokens', () => ({}));
vi.mock('@/lib/data/patient-auth', () => ({ getSignInPatient: vi.fn(), linkCandidates: vi.fn(), setLoginGroup: vi.fn() }));

import { getSignInPatient, linkCandidates, setLoginGroup } from '@/lib/data/patient-auth';
import { linkRecordsByVerifiedPhone, recordAtClinic } from '@/app/api/patients/me/_lib/linked-records';

const SELF = new Types.ObjectId('507f1f77bcf86cd799439033');
const OTHER = new Types.ObjectId('507f1f77bcf86cd799439044');
const CHILD = new Types.ObjectId('507f1f77bcf86cd799439055');
const DOB = new Date('1990-05-01T00:00:00Z');


describe('linkRecordsByVerifiedPhone', () => {
  beforeEach(() => vi.clearAllMocks());
  const S = String(SELF);
  const O = String(OTHER);
  const self = (extra: Record<string, unknown>) =>
    vi.mocked(getSignInPatient).mockResolvedValue({ _id: S, accountId: null, selfRegistered: null, ...extra } as any);

  it("links the same person's record at another clinic, not a family member sharing the phone", async () => {
    self({ firstName: 'Ana', lastName: 'Cruz', phone: '09171234567', dateOfBirth: DOB });
    vi.mocked(linkCandidates).mockResolvedValue([
      { _id: O, firstName: 'Ana Marie', lastName: 'Cruz', dateOfBirth: new Date('1990-05-01T00:00:00Z'), accountId: null },
      { _id: String(CHILD), firstName: 'Ben', lastName: 'Cruz', dateOfBirth: new Date('2015-02-03T00:00:00Z'), accountId: null },
    ]);

    await linkRecordsByVerifiedPhone(S, '+639171234567');

    // Matched on every spelling of the patient's own phone (never an emergency-contact number:
    // see the patient-auth integration test).
    const [selfId, variants] = vi.mocked(linkCandidates).mock.calls[0];
    expect(selfId).toBe(S);
    expect(variants).toEqual(expect.arrayContaining(['+639171234567', '09171234567']));
    expect(setLoginGroup).toHaveBeenCalledWith(S, [S, O], []);
  });

  it('merges into an existing account', async () => {
    const ACCOUNT = '507f1f77bcf86cd799439066';
    self({ firstName: 'Ana', lastName: 'Cruz', phone: '09171234567', dateOfBirth: DOB });
    vi.mocked(linkCandidates).mockResolvedValue([{ _id: O, firstName: 'ANA', lastName: 'Cruz', dateOfBirth: DOB, accountId: ACCOUNT }]);

    await linkRecordsByVerifiedPhone(S, '09171234567');

    expect(setLoginGroup).toHaveBeenCalledWith(ACCOUNT, [S, O], [ACCOUNT]);
  });

  it('keeps twins on one number apart (same birth date, different first name)', async () => {
    self({ firstName: 'Maria Clara', lastName: 'Cruz', phone: '09171234567', dateOfBirth: DOB });
    vi.mocked(linkCandidates).mockResolvedValue([{ _id: O, firstName: 'Maria Teresa', lastName: 'Cruz', dateOfBirth: DOB, accountId: null }]);

    await linkRecordsByVerifiedPhone(S, '09171234567');

    expect(setLoginGroup).not.toHaveBeenCalled();
  });

  it("links nothing when the code was sent to the record's contact number, not its own phone", async () => {
    self({ phone: '09998887777', dateOfBirth: DOB });

    await linkRecordsByVerifiedPhone(S, '09171234567');

    expect(linkCandidates).not.toHaveBeenCalled();
    expect(setLoginGroup).not.toHaveBeenCalled();
  });

  it('never links a self-registered record', async () => {
    self({ firstName: 'Ana', lastName: 'Cruz', phone: '09171234567', dateOfBirth: DOB, selfRegistered: true });
    await linkRecordsByVerifiedPhone(S, '09171234567');
    expect(linkCandidates).not.toHaveBeenCalled();
  });
});

describe('recordAtClinic', () => {
  it("picks the linked record registered at the clinic", () => {
    const linked = {
      patientIds: [SELF, OTHER],
      tenantIds: ['a', 'b'],
      records: [
        { _id: SELF, tenantIds: ['a'] },
        { _id: OTHER, tenantIds: ['b'] },
      ],
    };
    expect(recordAtClinic(linked, 'b')).toBe(OTHER);
    expect(recordAtClinic(linked, 'c')).toBeNull();
  });
});
