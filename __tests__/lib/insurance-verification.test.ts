import { describe, it, expect, beforeEach, vi } from 'vitest';
import { newId } from '@/lib/db/ids';
vi.mock('server-only', () => ({}));
import { verifyInsurance, batchVerifyInsurance } from '@/lib/automations/insurance-verification';
import { patientContacts } from '@/lib/data/patients';

vi.mock('@/lib/data/patients', () => ({ patientContacts: vi.fn() }));
vi.mock('@/lib/data/appointments', () => ({ appointmentsAwaitingInsuranceCheck: vi.fn(), markInsuranceChecked: vi.fn() }));

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn().mockResolvedValue({ automationSettings: { autoInsuranceVerification: true } }),
}));

vi.mock('@/lib/notifications', () => ({
  createNotification: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/lib/email', () => ({
  sendEmail: vi.fn().mockResolvedValue({}),
  escapeHtml: (v: unknown) => String(v ?? ''),
}));

vi.mock('@/lib/sms', () => ({
  sendSMS: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/lib/logger', () => ({
  default: {
    error: vi.fn(),
    info: vi.fn(),
  },
}));

// The patient record has no insurance field (Mongo's schema had none either), so every patient
// found reads as self-pay until insurance is stored somewhere.
describe('Insurance Verification', () => {
  const tenantId = newId();
  const patientId = newId();
  const onFile = { _id: String(patientId), firstName: 'Ana', lastName: 'Cruz' };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('verifyInsurance', () => {
    it('should return error if patient not found', async () => {
      vi.mocked(patientContacts).mockResolvedValue([]);

      const result = await verifyInsurance(patientId, tenantId);

      expect(result.verified).toBe(false);
      expect(result.errors).toContain('Patient not found');
      // Looked up at this clinic only
      expect(vi.mocked(patientContacts).mock.calls[0]).toEqual([[patientId], { tenantId: String(tenantId) }]);
    });

    it('reports a patient at the clinic as having no insurance on file', async () => {
      vi.mocked(patientContacts).mockResolvedValue([onFile] as any);

      const result = await verifyInsurance(patientId, tenantId);

      expect(result.verified).toBe(false);
      expect(result.errors).toContain('Patient does not have insurance information');
      expect(result.noInsurance).toBe(true);
    });
  });

  describe('batchVerifyInsurance', () => {
    it('counts self-pay patients as not verified', async () => {
      vi.mocked(patientContacts).mockResolvedValue([onFile] as any);

      const result = await batchVerifyInsurance([patientId, patientId], tenantId);

      expect(result.success).toBe(true);
      expect(result.verified).toBe(0);
      expect(result.failed).toBe(2);
      expect(result.results).toHaveLength(2);
      expect(result.results.every((r) => r.noInsurance)).toBe(true);
    });

    it('should handle errors gracefully', async () => {
      vi.mocked(patientContacts).mockRejectedValue(new Error('Database error'));

      const result = await batchVerifyInsurance([patientId], tenantId);

      expect(result.success).toBe(true);
      expect(result.verified).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.results[0].errors).toContain('Failed to verify insurance');
    });
  });
});
