import { NextRequest, NextResponse } from 'next/server';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getDefaultRetentionPolicies } from '@/lib/automations/data-retention';
import { auditRetentionCounts, documentRetentionCounts, flaggedRetentionCounts } from '@/lib/data/retention';

/**
 * Get data retention status
 * GET /api/data-retention/status
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  if (!isAdmin(session)) {
    return refuseAccess(session, 'Unauthorized - Admin access required', 'data-retention');
  }

  try {
    const policies = getDefaultRetentionPolicies();
    const status: any = {};

    for (const policy of policies) {
      const archiveDate = new Date();
      archiveDate.setDate(archiveDate.getDate() - policy.archiveAfterDays);

      let totalCount = 0;
      let archivedCount = 0;
      let toArchiveCount = 0;

      switch (policy.resource) {
        case 'appointments':
        case 'visits':
        case 'invoices':
        case 'lab-results':
        case 'prescriptions': {
          // toArchive applies the job's own rule (invoices: settled ones only).
          const c = await flaggedRetentionCounts(policy.resource, tenantId, archiveDate);
          totalCount = c.total;
          archivedCount = c.archived;
          toArchiveCount = c.toArchive;
          break;
        }
        case 'documents': {
          const c = await documentRetentionCounts(tenantId, archiveDate);
          totalCount = c.total;
          archivedCount = c.archived;
          toArchiveCount = c.toArchive;
          break;
        }
        case 'audit-logs': {
          // Archived entries live in files (lib/audit-archive.ts), not in the database. Whole
          // months move, so "to archive" counts up to the start of the month of archiveDate.
          const c = await auditRetentionCounts(tenantId, new Date(Date.UTC(archiveDate.getUTCFullYear(), archiveDate.getUTCMonth(), 1)));
          archivedCount = c.inFiles;
          totalCount = c.inDatabase + c.inFiles;
          toArchiveCount = c.toArchive;
          break;
        }
      }

      status[policy.resource] = {
        policy: {
          archiveAfterDays: policy.archiveAfterDays,
          deleteAfterDays: policy.deleteAfterDays,
        },
        counts: {
          total: totalCount,
          archived: archivedCount,
          active: totalCount - archivedCount,
          toArchive: toArchiveCount,
        },
      };
    }

    return NextResponse.json({
      success: true,
      data: status,
    });
  } catch (error: any) {
    console.error('Error getting retention status:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to get retention status' },
      { status: 500 }
    );
  }
}

