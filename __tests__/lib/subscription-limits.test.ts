vi.mock('server-only', () => ({}));
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { checkSubscriptionLimit } from '@/lib/subscription-limits';
import { Types } from 'mongoose';

// Mock dependencies
vi.mock('@/lib/mongodb', () => ({
  default: vi.fn(),
}));

vi.mock('@/lib/subscription', () => ({
  checkSubscriptionStatus: vi.fn(),
}));

vi.mock('@/lib/data/patients', () => ({
  countClinicPatients: vi.fn(),
}));

vi.mock('@/lib/data/users', () => ({
  countOpenTenantUsers: vi.fn(),
}));

vi.mock('@/lib/data/doctors', () => ({
  countActiveDoctors: vi.fn(),
}));

vi.mock('@/models/Appointment', () => ({
  default: {
    countDocuments: vi.fn(),
  },
}));

describe('Subscription Limits', () => {
  const tenantId = new Types.ObjectId();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('checkSubscriptionLimit', () => {
    it('should allow action when under limit', async () => {
      const { checkSubscriptionStatus } = await import('@/lib/subscription');
      const { countClinicPatients } = await import('@/lib/data/patients');

      vi.mocked(checkSubscriptionStatus).mockResolvedValue({
        isActive: true,
        isExpired: false,
        isTrial: false,
        plan: 'basic',
        status: 'active',
        expiresAt: null,
        daysRemaining: null,
      });

      vi.mocked(countClinicPatients).mockResolvedValue(50); // Under limit of 100

      const result = await checkSubscriptionLimit(tenantId, 'createPatient');

      expect(result.allowed).toBe(true);
      expect(result.current).toBe(50);
      expect(result.limit).toBe(100);
    });

    it('should deny action when limit exceeded', async () => {
      const { checkSubscriptionStatus } = await import('@/lib/subscription');
      const { countClinicPatients } = await import('@/lib/data/patients');

      vi.mocked(checkSubscriptionStatus).mockResolvedValue({
        isActive: true,
        isExpired: false,
        isTrial: false,
        plan: 'basic',
        status: 'active',
        expiresAt: null,
        daysRemaining: null,
      });

      vi.mocked(countClinicPatients).mockResolvedValue(101); // Over limit of 100

      const result = await checkSubscriptionLimit(tenantId, 'createPatient');

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('patients limit');
    });

    it('should deny action when subscription expired', async () => {
      const { checkSubscriptionStatus } = await import('@/lib/subscription');

      vi.mocked(checkSubscriptionStatus).mockResolvedValue({
        isActive: false,
        isExpired: true,
        isTrial: false,
        plan: 'trial',
        status: 'expired',
        expiresAt: null,
        daysRemaining: null,
      });

      const result = await checkSubscriptionLimit(tenantId, 'createPatient');

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('expired');
    });
  });
});

