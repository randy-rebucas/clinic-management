import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  applyDataRetentionPolicy,
  getDefaultRetentionPolicies,
  processDataRetentionForAllTenants,
} from '@/lib/automations/data-retention';

vi.mock('@/lib/data/retention', () => ({
  archiveFlaggedRows: vi.fn(),
  archiveOldDocuments: vi.fn(),
}));
vi.mock('@/lib/data/tenants', () => ({ listActiveTenantZones: vi.fn() }));

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn(),
}));

vi.mock('@/lib/audit-archive', () => ({
  AUDIT_ARCHIVE_DEFAULTS: { keepInDatabaseDays: 90, keepArchiveDays: 1826 },
  archiveAuditLogs: vi.fn(),
  deleteExpiredArchives: vi.fn(),
  isArchiveStorageConfigured: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  default: {
    error: vi.fn(),
    info: vi.fn(),
  },
}));

describe('Data Retention', () => {
  const tenantId = '507f1f77bcf86cd799439011';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getDefaultRetentionPolicies', () => {
    it('should return default retention policies', () => {
      const policies = getDefaultRetentionPolicies();

      expect(policies).toBeInstanceOf(Array);
      expect(policies.length).toBeGreaterThan(0);
      expect(policies[0]).toHaveProperty('resource');
      expect(policies[0]).toHaveProperty('archiveAfterDays');
      expect(policies[0]).toHaveProperty('deleteAfterDays');
    });

    it('should have patients never archived or deleted', () => {
      const policies = getDefaultRetentionPolicies();
      const patientPolicy = policies.find((p) => p.resource === 'patients');

      expect(patientPolicy).toBeDefined();
      expect(patientPolicy?.archiveAfterDays).toBe(0);
      expect(patientPolicy?.deleteAfterDays).toBe(0);
    });

    it('should only ever delete audit logs', () => {
      const deletable = getDefaultRetentionPolicies().filter((p) => p.deleteAfterDays > 0);
      expect(deletable.map((p) => p.resource)).toEqual(['audit-logs']);
    });
  });

  describe('applyDataRetentionPolicy', () => {
    it('should return early if feature is disabled', async () => {
      const { getSettings } = await import('@/lib/settings');
      vi.mocked(getSettings).mockResolvedValue({
        automationSettings: {
          autoDataRetention: false,
        },
      } as any);

      const result = await applyDataRetentionPolicy(tenantId);

      expect(result.success).toBe(true);
      expect(result.archived).toEqual({});
      expect(result.deleted).toEqual({});
    });

    it('should archive old records in tenant-scoped batches', async () => {
      const { getSettings } = await import('@/lib/settings');
      const retention = await import('@/lib/data/retention');

      vi.mocked(getSettings).mockResolvedValue({
        automationSettings: {
          autoDataRetention: true,
        },
      } as any);

      vi.mocked(retention.archiveFlaggedRows).mockResolvedValue(2);

      const result = await applyDataRetentionPolicy(tenantId, [
        {
          resource: 'appointments',
          archiveAfterDays: 365,
          deleteAfterDays: 0,
        },
      ]);

      expect(result.success).toBe(true);
      expect(result.archived.appointments).toBe(2);
      const [resource, tid, before] = vi.mocked(retention.archiveFlaggedRows).mock.calls[0];
      expect([resource, tid]).toEqual(['appointments', tenantId]);
      expect(Date.now() - before.getTime()).toBeGreaterThanOrEqual(365 * 86_400_000 - 1000);
    });

    it('moves audit logs to archive files instead of deleting them', async () => {
      const { getSettings } = await import('@/lib/settings');
      const retention = await import('@/lib/data/retention');
      const archive = await import('@/lib/audit-archive');

      vi.mocked(getSettings).mockResolvedValue({ automationSettings: { autoDataRetention: true } } as any);
      vi.mocked(archive.isArchiveStorageConfigured).mockReturnValue(true);
      vi.mocked(archive.archiveAuditLogs).mockResolvedValue({ entries: 7, files: 1 });
      vi.mocked(archive.deleteExpiredArchives).mockResolvedValue(2);

      const result = await applyDataRetentionPolicy(tenantId, [
        { resource: 'audit-logs', archiveAfterDays: 90, deleteAfterDays: 1826 },
      ]);

      expect(archive.archiveAuditLogs).toHaveBeenCalledWith(tenantId, 90);
      expect(archive.deleteExpiredArchives).toHaveBeenCalledWith(tenantId, 1826);
      expect(result.archived['audit-logs']).toBe(7);
      expect(retention.archiveFlaggedRows).not.toHaveBeenCalled();
    });

    it('leaves audit logs alone when no archive storage is set up', async () => {
      const { getSettings } = await import('@/lib/settings');
      const archive = await import('@/lib/audit-archive');

      vi.mocked(getSettings).mockResolvedValue({ automationSettings: { autoDataRetention: true } } as any);
      vi.mocked(archive.isArchiveStorageConfigured).mockReturnValue(false);

      await applyDataRetentionPolicy(tenantId, [{ resource: 'audit-logs', archiveAfterDays: 90, deleteAfterDays: 1826 }]);

      expect(archive.archiveAuditLogs).not.toHaveBeenCalled();
      expect(archive.deleteExpiredArchives).not.toHaveBeenCalled();
    });
  });

  describe('processDataRetentionForAllTenants', () => {
    it('should process all tenants', async () => {
      const { listActiveTenantZones } = await import('@/lib/data/tenants');
      vi.mocked(listActiveTenantZones).mockResolvedValue([
        { id: '507f1f77bcf86cd799439012', name: 'A', displayName: null, timezone: null },
        { id: '507f1f77bcf86cd799439013', name: 'B', displayName: null, timezone: null },
      ] as any);

      const { getSettings } = await import('@/lib/settings');
      vi.mocked(getSettings).mockResolvedValue({
        automationSettings: {
          autoDataRetention: false,
        },
      } as any);

      const result = await processDataRetentionForAllTenants();

      expect(result.success).toBe(true);
      expect(result.tenantsProcessed).toBe(2);
    });
  });
});
