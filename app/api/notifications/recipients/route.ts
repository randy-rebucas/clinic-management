import { NextResponse } from 'next/server';
import { clinicColleagues } from '@/lib/data/notifications';
import { refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { STAFF_SENDER_ROLES } from '@/lib/notify';

/**
 * GET /api/notifications/recipients — who a doctor or admin can send a notification to:
 * the clinic's active staff (not the caller) and the roles among them.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  if (!STAFF_SENDER_ROLES.includes(ctx.session.role)) {
    return refuseAccess(ctx.session, 'Only doctors and clinic administrators can send notifications', 'notifications', 'write');
  }

  const users = await clinicColleagues(ctx.tenantId, ctx.session.userId, 500);

  const staff = users
    .filter((u) => u.role !== 'medical-representative')
    .map((u) => ({ id: u.id, name: u.name || u.email, role: u.role ?? null, roleLabel: u.roleLabel ?? u.role ?? null }));
  const roles = [...new Map(staff.filter((s) => s.role).map((s) => [s.role!, { name: s.role!, label: s.roleLabel ?? s.role! }])).values()];

  return NextResponse.json({ success: true, data: { staff, roles } });
}
