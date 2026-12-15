import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/reps', () => ({
  activeRepCodeOf: vi.fn(),
  disableRepCodes: vi.fn(),
  insertReferralCode: vi.fn(),
  referredClinics: vi.fn(),
}));

import { activeRepCodeOf, disableRepCodes, insertReferralCode, referredClinics } from '@/lib/data/reps';
import { repReferralView } from '@/lib/rep-referral';

const REP = '64b000000000000000000a01';

// The order itself (newest referral first, then newest clinic) is checked in
// __tests__/integration/reps.int.test.ts.
describe('repReferralView: referred clinics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(activeRepCodeOf).mockResolvedValue({ code: 'REP-7K2PQX', repId: REP } as any);
    vi.mocked(referredClinics).mockResolvedValue({
      clinics: [{ name: 'Late Joiner', displayName: null, at: new Date('2026-11-10T00:00:00Z') }],
      total: 1,
    } as any);
  });

  it('dates each clinic by its referral (joinedOn = referral.at)', async () => {
    const view = await repReferralView(REP);
    expect(referredClinics).toHaveBeenCalledWith(REP, 50);
    expect(view.clinics).toEqual([{ name: 'Late Joiner', joinedOn: '2026-11-10T00:00:00.000Z' }]);
    expect(view.total).toBe(1);
  });

  it('a new code turns the old ones off first', async () => {
    vi.mocked(activeRepCodeOf).mockResolvedValueOnce(null);
    vi.mocked(insertReferralCode).mockResolvedValueOnce({ code: 'REP-ABCDEF', repId: REP } as any);
    const view = await repReferralView(REP, { regenerate: true });
    expect(disableRepCodes).toHaveBeenCalledWith(REP);
    expect(view.code).toBe('REP-ABCDEF');
  });
});
