import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { findActiveTenantUserWithRole } from '@/lib/data/subscriptions';
import { createViewAsSession, type StaffRole } from '@/app/lib/dal';
import { consumeViewAsHandoff } from '@/lib/platform-auth';
import { getTenantContext } from '@/lib/tenant';
import { createAuditLog } from '@/lib/audit';
import { getClientIp } from '@/lib/middleware/rate-limit';

/**
 * GET /api/platform/view-as?t=<hand-off token>  (on the clinic's subdomain)
 * Spends the platform console's hand-off token and starts a read-only session as the
 * named clinic admin, then opens the dashboard.
 */
export async function GET(request: NextRequest) {
  const fail = (reason: string) =>
    new NextResponse(`View as clinic failed: ${reason}. Start again from the platform console.`, {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });

  const handoff = await consumeViewAsHandoff(request.nextUrl.searchParams.get('t'));
  if (!handoff) return fail('the link is invalid, expired or already used');

  const ctx = await getTenantContext();
  if (ctx.tenantId !== handoff.tenantId) return fail('the link belongs to another clinic');

  const user = await findActiveTenantUserWithRole(handoff.tenantId, handoff.userId);
  if (!user) return fail('that admin account is no longer active');

  await createViewAsSession({
    userId: user.id,
    email: user.email,
    role: (user.roleName ?? 'admin') as StaffRole,
    roleId: user.roleName ? user.roleId : undefined,
    tenantId: handoff.tenantId,
    sessionVersion: user.sessionVersion ?? 0,
    platformEmail: handoff.platformEmail,
  });

  const h = await headers();
  await createAuditLog({
    userEmail: handoff.platformEmail,
    userRole: 'platform-admin',
    tenantId: handoff.tenantId,
    action: 'view',
    resource: 'system',
    resourceId: user.id,
    ipAddress: getClientIp(h),
    userAgent: h.get('user-agent') ?? undefined,
    description: `Platform admin ${handoff.platformEmail} opened a read-only view of the clinic as ${user.email}`,
    metadata: { platform: true, viewAs: user.email },
  });

  return NextResponse.redirect(new URL('/dashboard', request.url));
}
