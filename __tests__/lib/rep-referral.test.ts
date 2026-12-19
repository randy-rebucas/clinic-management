import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/reps', () => ({
  referralCodeByCode: vi.fn(),
  getRepRow: vi.fn(),
  repTenantIds: vi.fn(),
  countReferralUse: vi.fn(),
  linkRepToClinic: vi.fn(),
  setTenantReferralIfNone: vi.fn(),
}));

import { countReferralUse, getRepRow, linkRepToClinic, referralCodeByCode, repTenantIds, setTenantReferralIfNone } from '@/lib/data/reps';
import { lookupReferralCode, newRepCode, normalizeReferralCode, redeemReferralCode, referralLink } from '@/lib/rep-referral';

const CODE_ID = '64b000000000000000000c01';
const REP = '64b000000000000000000a01';
const TENANT = '64b000000000000000000b01';

const codeDoc = (over: Record<string, unknown> = {}) =>
  ({ id: CODE_ID, code: 'REP-7K2PQX', repId: REP, status: 'active', uses: 0, maxUses: null, expiresAt: null, ...over }) as any;
const activeRep = { firstName: 'Lance', lastName: 'Reyes', company: 'Unilab', status: 'active', isActivated: true };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(referralCodeByCode).mockResolvedValue(codeDoc());
  vi.mocked(getRepRow).mockResolvedValue(activeRep as any);
  vi.mocked(repTenantIds).mockResolvedValue(new Map());
});

describe('codes', () => {
  it('makes readable REP- codes without look-alike characters', () => {
    for (let i = 0; i < 50; i++) expect(newRepCode()).toMatch(/^REP-[A-HJKMNP-Z2-9]{6}$/);
  });
  it('normalizes what a clinic types', () => {
    expect(normalizeReferralCode(' rep-7k2pqx ')).toBe('REP-7K2PQX');
    expect(normalizeReferralCode('ab')).toBeNull();
    expect(normalizeReferralCode('bad code!')).toBeNull();
    expect(normalizeReferralCode(42)).toBeNull();
  });
  it('builds the signup link', () => {
    expect(referralLink('REP-7K2PQX')).toMatch(/\/tenant-onboard\?ref=REP-7K2PQX$/);
  });
});

describe('lookupReferralCode', () => {
  it('names the rep for a usable code', async () => {
    const r = await lookupReferralCode('rep-7k2pqx');
    expect(r).toMatchObject({ ok: true, code: 'REP-7K2PQX', rep: { name: 'Lance Reyes', company: 'Unilab' } });
  });
  it.each([
    ['disabled', codeDoc({ status: 'disabled' }), /isn’t valid/],
    ['expired', codeDoc({ expiresAt: new Date(Date.now() - 1000) }), /expired/],
    ['used up', codeDoc({ maxUses: 3, uses: 3 }), /used up/],
    ['unknown', null, /isn’t valid/],
  ])('refuses a %s code', async (_, doc, msg) => {
    vi.mocked(referralCodeByCode).mockResolvedValue(doc);
    const r = await lookupReferralCode('REP-7K2PQX');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(msg);
  });
  it('refuses the code of a rep who is not activated', async () => {
    vi.mocked(getRepRow).mockResolvedValue({ ...activeRep, isActivated: false } as any);
    expect((await lookupReferralCode('REP-7K2PQX')).ok).toBe(false);
  });
});

describe('redeemReferralCode', () => {
  it('links the rep, counts the use and records the referrer once', async () => {
    vi.mocked(countReferralUse).mockResolvedValue(true);
    const r = await redeemReferralCode(TENANT, 'REP-7K2PQX');
    expect(r).toMatchObject({ ok: true, alreadyLinked: false });
    expect(countReferralUse).toHaveBeenCalledWith(CODE_ID);
    expect(linkRepToClinic).toHaveBeenCalledWith(REP, TENANT);
    expect(setTenantReferralIfNone).toHaveBeenCalledWith(TENANT, expect.objectContaining({ codeId: CODE_ID, code: 'REP-7K2PQX', repId: REP }));
  });
  it('does not count a rep the clinic already has', async () => {
    vi.mocked(repTenantIds).mockResolvedValue(new Map([[REP, [TENANT]]]));
    const r = await redeemReferralCode(TENANT, 'REP-7K2PQX');
    expect(r).toMatchObject({ ok: true, alreadyLinked: true });
    expect(countReferralUse).not.toHaveBeenCalled();
    expect(linkRepToClinic).not.toHaveBeenCalled();
  });
  it('refuses when the last use was taken in the meantime', async () => {
    vi.mocked(countReferralUse).mockResolvedValue(false);
    const r = await redeemReferralCode(TENANT, 'REP-7K2PQX');
    expect(r.ok).toBe(false);
    expect(linkRepToClinic).not.toHaveBeenCalled();
  });
});
