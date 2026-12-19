import { NextResponse } from 'next/server';
import { documentInsights } from '@/lib/data/documents';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { EXPIRING_DAYS } from '@/lib/documents';

/**
 * GET /api/documents/insights
 *
 * What the documents page opens with, clinic-wide and in one aggregation: active documents by
 * kind, what is not filed to any patient, what has expired or expires within 30 days, how many
 * are staff only, and the storage the files take.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'documents', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const now = new Date();
    const horizon = new Date(now.getTime() + EXPIRING_DAYS * 86400000);
    return NextResponse.json({ success: true, data: await documentInsights(tenantId, now, horizon) });
  } catch (error) {
    console.error('Error building document insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the document figures' }, { status: 500 });
  }
}
