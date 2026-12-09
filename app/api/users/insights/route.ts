import { NextResponse } from 'next/server';
import { listTenantRolesWithPermissions } from '@/lib/data/roles';
import { tenantUserFigures } from '@/lib/data/users';
import { IDLE_DAYS } from '@/lib/admin-overview.shared';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { USER_STATES, type UserInsights, type UserState } from '@/lib/users';

/**
 * GET /api/users/insights — admin only. Clinic-wide account figures for /admin/users:
 * accounts per state, the clinic's roles with how many live accounts hold each, two-step
 * coverage, idle accounts. Counts never shrink with the list's filters.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;
  if (!isAdmin(session)) {
    return refuseAccess(session, 'Admin access required', 'users');
  }

  try {
    const [allRoles, { counts, perRole: roleCounts }] = await Promise.all([
      listTenantRolesWithPermissions(tenantId),
      tenantUserFigures(tenantId, IDLE_DAYS),
    ]);
    // Same order as before: highest level first, then by label.
    const roles = [...allRoles].sort(
      (a, b) => (b.level ?? -1) - (a.level ?? -1) || (a.displayName || '').localeCompare(b.displayName || '')
    );

    const perRole = new Map(roleCounts.map((r) => [r.roleId, r.n]));
    const data: UserInsights = {
      byState: Object.fromEntries(USER_STATES.map((s) => [s, counts[s] ?? 0])) as Record<UserState, number>,
      roles: roles.map((r) => ({
        _id: r._id,
        name: r.name,
        displayName: r.displayName || r.name,
        description: r.description?.trim() || null,
        isActive: r.isActive !== false,
        count: perRole.get(r._id) ?? 0,
      })),
      twoStep: { on: counts.twoStepOn, total: counts.twoStepTotal, adminsWithout: counts.adminsWithout },
      idle: counts.idle,
      signedInWeek: counts.signedInWeek,
    };
    return NextResponse.json({ success: true, data });
  } catch (error) {
    console.error('Error loading user insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load account figures' }, { status: 500 });
  }
}
