import { describe, it, expect } from 'vitest';
import { claimProblem, suggestedWithholding } from '@/lib/hmo';

// Posting remittances, closing transmittals, claim holds and withholding states run in Postgres
// transactions: covered in __tests__/integration/billing.int.test.ts.

describe('suggestedWithholding', () => {
  it('blends the services and professional-fee rates on the amount net of VAT', () => {
    // 1,120 claim, VAT-inclusive (net 1,000); half professional fee at 10%, half services at 2%
    expect(suggestedWithholding({ amount: 1120, pfShare: 0.5, netFactor: 1000 / 1120, servicesRate: 2, professionalRate: 10 })).toBe(60);
  });
  it('uses the services rate alone when there is no professional fee', () => {
    expect(suggestedWithholding({ amount: 500, pfShare: 0, netFactor: 1, servicesRate: 2, professionalRate: 10 })).toBe(10);
  });
});

describe('claimProblem', () => {
  it('asks for the LOA when the HMO needs one', () => {
    expect(claimProblem({ loaNumber: '', amount: 100 }, { requiresLoa: true })).toMatch(/LOA/);
    expect(claimProblem({ loaNumber: 'A-1', amount: 100 }, { requiresLoa: true })).toBeNull();
    expect(claimProblem({ amount: 100 }, { requiresLoa: false })).toBeNull();
  });
  it('refuses a claim with nothing to claim', () => {
    expect(claimProblem({ loaNumber: 'A', amount: 0 }, { requiresLoa: true })).toMatch(/No amount/);
  });
});
