import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/sms', () => ({ sendSMS: vi.fn().mockResolvedValue({ success: true }) }));
vi.mock('@/lib/data/emcr-invites', () => ({
  findInviteByHash: vi.fn(),
  insertInvite: vi.fn(),
  patientContacts: vi.fn(),
  revokeOpenInvites: vi.fn(),
  spendInvite: vi.fn(),
}));
vi.mock('@/lib/data/emcr-accounts', () => ({ addEmcrDependents: vi.fn() }));
vi.mock('@/lib/data/tenants', () => ({ clinicDisplayNames: vi.fn(async () => new Map()) }));
vi.mock('@/app/api/patients/me/_lib/linked-records', () => ({ linkRecordsByVerifiedPhone: vi.fn() }));
vi.mock('@/lib/patient-family', () => ({ addClinicGuardian: vi.fn(), personRecordIds: vi.fn(async (id: unknown) => [id]) }));
vi.mock('@/lib/emcr/account', () => ({ attachSelf: vi.fn(), forgetAccountCache: vi.fn() }));
vi.mock('@/lib/emcr/login-id', () => ({ ensureLoginId: vi.fn() }));

import { findInviteByHash, patientContacts, spendInvite } from '@/lib/data/emcr-invites';
import { addEmcrDependents } from '@/lib/data/emcr-accounts';
import { addClinicGuardian } from '@/lib/patient-family';
import { attachSelf } from '@/lib/emcr/account';
import { linkRecordsByVerifiedPhone } from '@/app/api/patients/me/_lib/linked-records';
import {
  findUsableInvite,
  formatInviteCode,
  generateInviteCode,
  hashInviteCode,
  parseInviteCode,
  redeemInvite,
  type InviteLean,
} from '@/lib/emcr/invite';

let n = 0;
const newId = () => (++n).toString(16).padStart(24, 'a');
const TENANT = newId();
const CHILD = newId();
const SIBLING = newId();
const PARENT = newId();
const PHONE = '+639171234567';

const records = (rows: { _id: string; phone: string }[]) => vi.mocked(patientContacts).mockResolvedValue(rows as any);

function invite(overrides: Partial<InviteLean> = {}): InviteLean {
  return {
    _id: newId(),
    tenantId: TENANT,
    mode: 'guardian',
    patientId: CHILD,
    dependentIds: [SIBLING],
    relationship: 'child',
    phone: PHONE,
    expiresAt: new Date(Date.now() + 86_400_000),
    ...overrides,
  };
}

describe('invite codes', () => {
  it('generates 8 unambiguous characters', () => {
    for (let i = 0; i < 50; i++) expect(generateInviteCode()).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
  });

  it('reads the typed code, the texted link and the app link', () => {
    expect(parseInviteCode(' abcd-2345 ')).toBe('ABCD2345');
    expect(parseInviteCode('https://myclinicsoft.com/i/ABCD2345')).toBe('ABCD2345');
    expect(parseInviteCode('myclinicsoft://invite?c=ABCD2345')).toBe('ABCD2345');
    expect(formatInviteCode('ABCD2345')).toBe('ABCD-2345');
  });

  it('rejects malformed codes', () => {
    expect(parseInviteCode('ABCD234')).toBeNull();
    expect(parseInviteCode('ABCD0345')).toBeNull(); // 0 is not in the alphabet
    expect(parseInviteCode('{"t":"qr"}')).toBeNull();
    expect(parseInviteCode(42)).toBeNull();
  });

  it('treats revoked invites as unknown', async () => {
    vi.mocked(findInviteByHash).mockResolvedValue({ ...invite(), revokedAt: new Date() });
    expect(await findUsableInvite('ABCD2345')).toEqual({ ok: false, reason: 'invalid' });
    expect(findInviteByHash).toHaveBeenCalledWith(hashInviteCode('ABCD2345'));
  });

  it('reports used and expired invites', async () => {
    vi.mocked(findInviteByHash).mockResolvedValueOnce({ ...invite(), usedAt: new Date() });
    expect(await findUsableInvite('ABCD2345')).toEqual({ ok: false, reason: 'used' });
    vi.mocked(findInviteByHash).mockResolvedValueOnce(invite({ expiresAt: new Date(Date.now() - 1000) }));
    expect(await findUsableInvite('ABCD2345')).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('redeemInvite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(spendInvite).mockResolvedValue(true);
  });

  it('guardian invite without own record: adds every child as a clinic dependent on the account', async () => {
    records([{ _id: CHILD, phone: PHONE }, { _id: SIBLING, phone: PHONE }]);
    const account = { _id: newId(), phone: PHONE, dependents: [] };
    expect(await redeemInvite(invite(), account)).toEqual({ ok: true, accountId: account._id });
    expect(patientContacts).toHaveBeenCalledWith([CHILD, SIBLING], { tenantId: TENANT, activeOnly: true });
    const [accountId, added] = vi.mocked(addEmcrDependents).mock.calls[0];
    expect(accountId).toBe(account._id);
    expect(added).toEqual([
      { patientId: CHILD, source: 'clinic', tenantId: TENANT, relationship: 'child' },
      { patientId: SIBLING, source: 'clinic', tenantId: TENANT, relationship: 'child' },
    ]);
  });

  it('guardian invite with own record: links on the children’s records at this clinic', async () => {
    records([{ _id: CHILD, phone: PHONE }]);
    const account = { _id: newId(), phone: PHONE, selfPatientId: PARENT };
    await redeemInvite(invite({ dependentIds: [] }), account);
    expect(addClinicGuardian).toHaveBeenCalledWith({ dependentId: CHILD, guardianId: PARENT, tenantId: TENANT, relationship: 'child' });
    expect(addEmcrDependents).not.toHaveBeenCalled();
  });

  it('self invite: attaches the record as the holder', async () => {
    records([{ _id: PARENT, phone: '09171234567' }]);
    const account = { _id: newId(), phone: PHONE };
    expect(await redeemInvite(invite({ mode: 'self', patientId: PARENT, dependentIds: [] }), account)).toMatchObject({ ok: true });
    expect(linkRecordsByVerifiedPhone).toHaveBeenCalledTimes(1);
    vi.mocked(linkRecordsByVerifiedPhone).mockClear();

    // Staff temporary password: nobody proved the phone, so other clinics stay out of it.
    const unproven = invite({ mode: 'self', patientId: PARENT, dependentIds: [] });
    expect(await redeemInvite(unproven, account, { phoneProven: false })).toMatchObject({ ok: true });
    expect(linkRecordsByVerifiedPhone).not.toHaveBeenCalled();
    expect(attachSelf).toHaveBeenCalledWith(account._id, PARENT);
  });

  it('self invite: refuses once the clinic changed the record’s phone', async () => {
    records([{ _id: PARENT, phone: '+639189999999' }]);
    const result = await redeemInvite(invite({ mode: 'self', patientId: PARENT }), { _id: newId(), phone: PHONE });
    expect(result).toEqual({ ok: false, reason: 'record_changed' });
    expect(spendInvite).not.toHaveBeenCalled();
  });

  it('self invite: refuses an account that already holds someone else', async () => {
    records([{ _id: PARENT, phone: PHONE }]);
    const result = await redeemInvite(invite({ mode: 'self', patientId: PARENT }), {
      _id: newId(),
      phone: PHONE,
      selfPatientId: newId(),
    });
    expect(result).toEqual({ ok: false, reason: 'self_taken' });
  });

  it('spends the invite once', async () => {
    records([{ _id: CHILD, phone: PHONE }]);
    vi.mocked(spendInvite).mockResolvedValue(false);
    expect(await redeemInvite(invite(), { _id: newId(), phone: PHONE })).toEqual({ ok: false, reason: 'used' });
    expect(addEmcrDependents).not.toHaveBeenCalled();
  });
});
