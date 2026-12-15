import { describe, it, expect, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/platform-invoices', () => ({}));
vi.mock('@/lib/data/sponsorships', () => ({}));
vi.mock('@/lib/platform-config', () => ({ getBillingIssuer: vi.fn(), platformSerialKey: (p: string) => p }));
vi.mock('@/lib/email', () => ({ sendEmail: vi.fn(), escapeHtml: (v: unknown) => String(v) }));
vi.mock('@/lib/pdf', () => ({ htmlToPdf: vi.fn(), pdfFilename: vi.fn() }));

import { vatSplit } from '@/lib/platform-invoice';

// Issuing, holding, serials and cancelling run against Postgres in
// __tests__/integration/subscriptions.int.test.ts.
describe('subscription sales invoices', () => {
  it('splits VAT out of the amount only for a VAT-registered issuer', () => {
    expect(vatSplit(1120, { vatRegime: 'vat', vatRate: 12 })).toEqual({ vatableSales: 1000, vatAmount: 120 });
    expect(vatSplit(1120, { vatRegime: 'non_vat', vatRate: 12 })).toEqual({ vatableSales: 0, vatAmount: 0 });
  });
});
