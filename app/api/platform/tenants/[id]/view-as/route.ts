import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { findActiveClinicAdmin, tenantSubdomainAndStatus } from '@/lib/data/subscriptions';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';
import { isValidId, notFound } from '@/lib/api/tenant-session';
import { requirePlatformApi, isPlatformError, issueViewAsHandoff } from '@/lib/platform-auth';

const BodySchema = z.object({
  /** The clinic admin to view as. Defaults to the clinic's longest-standing active admin. */
  userId: zObjectId.optional(),
});

/**
 * POST /api/platform/tenants/:id/view-as
 * Returns the clinic-subdomain URL that opens a 30-minute read-only session as one of the
 * clinic's admins. The URL carries a one-minute, single-use hand-off token.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformApi();
  if (isPlatformError(admin)) return admin;
  const { id } = await params;
  if (!isValidId(id)) return notFound('Clinic');

  const parsed = await parseBody(request, BodySchema);
  if (isValidationError(parsed)) return parsed;

  const tenant = await tenantSubdomainAndStatus(id);
  if (!tenant) return notFound('Clinic');
  if (tenant.status !== 'active') {
    return NextResponse.json({ success: false, error: 'Reactivate the clinic before viewing it.' }, { status: 409 });
  }

  const user = await findActiveClinicAdmin(id, parsed.data.userId);
  if (!user) {
    return NextResponse.json({ success: false, error: 'This clinic has no active admin to view as.' }, { status: 409 });
  }

  const token = await issueViewAsHandoff({ tenantId: id.toLowerCase(), userId: user.id, platformEmail: admin.email });
  const here = new URL(request.url);
  const url = new URL(`/api/platform/view-as`, `${here.protocol}//${tenant.subdomain}.${here.host}`);
  url.searchParams.set('t', token);
  return NextResponse.json({ success: true, data: { url: url.toString() } });
}
