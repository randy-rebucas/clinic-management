import { describe, it, expect, beforeEach, vi } from 'vitest';
import { calculateStorageUsage, checkStorageLimit, formatBytes } from '@/lib/storage-tracking';

vi.mock('@/lib/data/documents', () => ({ storageTotals: vi.fn() }));
vi.mock('@/lib/data/settings', () => ({ displayAdBytes: vi.fn() }));

vi.mock('@/lib/subscription', () => ({
  checkSubscriptionStatus: vi.fn(),
}));

import { storageTotals } from '@/lib/data/documents';
import { displayAdBytes } from '@/lib/data/settings';
import { checkSubscriptionStatus } from '@/lib/subscription';

describe('Storage Tracking', () => {
  const tenantId = '507f1f77bcf86cd799439011';

  beforeEach(() => {
    vi.clearAllMocks();
    // 1 MB on Cloudinary + 500 KB base64 documents
    // Patient, visit and lab files: 2 KB of inline visit files.
    vi.mocked(storageTotals).mockResolvedValue({
      documentsBytes: 1500000,
      documentsCloudinaryBytes: 1000000,
      attachments: [{ total: 0, base64: 0 }, { total: 2000, base64: 2000 }, { total: 0, base64: 0 }],
    });
    vi.mocked(displayAdBytes).mockResolvedValue(0);
    vi.mocked(checkSubscriptionStatus).mockResolvedValue({
      isActive: true,
      isExpired: false,
      isTrial: false,
      plan: 'basic',
      status: 'active',
      expiresAt: null,
      daysRemaining: null,
    } as any);
  });

  describe('formatBytes', () => {
    it('should format bytes correctly', () => {
      expect(formatBytes(0)).toBe('0 Bytes');
      expect(formatBytes(1024)).toBe('1 KB');
      expect(formatBytes(1048576)).toBe('1 MB');
      expect(formatBytes(1073741824)).toBe('1 GB');
    });
  });

  describe('calculateStorageUsage', () => {
    it('sums documents and attachments, scoped to the tenant', async () => {
      const usage = await calculateStorageUsage(tenantId);

      expect(usage.documentsBytes).toBe(1500000);
      expect(usage.attachmentsBytes).toBe(2000);
      expect(usage.totalBytes).toBe(1502000);
      expect(usage.cloudinaryBytes).toBe(1000000);
      expect(usage.base64Bytes).toBe(502000);
      expect(usage.limitGB).toBe(5); // Basic plan

      expect(storageTotals).toHaveBeenCalledWith(tenantId);
    });

    it('counts the waiting-room ad images as Cloudinary storage', async () => {
      vi.mocked(displayAdBytes).mockResolvedValue(300000);
      const usage = await calculateStorageUsage(tenantId);

      expect(usage.displayAdsBytes).toBe(300000);
      expect(usage.totalBytes).toBe(1802000);
      expect(usage.cloudinaryBytes).toBe(1300000);
      expect(displayAdBytes).toHaveBeenCalledWith(String(tenantId));
    });
  });

  describe('checkStorageLimit', () => {
    it('should allow upload when under limit', async () => {
      const result = await checkStorageLimit(tenantId, 1000000);
      expect(result.allowed).toBe(true);
      expect(result.wouldExceed).toBe(false);
      expect(result).toHaveProperty('currentUsage');
    });

    it('should reject upload that would exceed the limit', async () => {
      const result = await checkStorageLimit(tenantId, 6 * 1024 * 1024 * 1024);
      expect(result.allowed).toBe(false);
      expect(result.wouldExceed).toBe(true);
    });
  });
});
