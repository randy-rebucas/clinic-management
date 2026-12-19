import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { findTenantRole } from '@/lib/data/roles';
import { findTenantAccount, updateTenantAccount } from '@/lib/data/users';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { createAuditLog } from '@/lib/audit';
import { revokeUserSessions } from '@/app/lib/dal';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';

const updateUserRoleSchema = z.object({ roleId: zObjectId });

// Update user's role - admin only
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  if (!isAdmin(session)) {
    return refuseAccess(session, 'Admin access required');
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('User');

    const parsed = await parseBody(request, updateUserRoleSchema);
    if (isValidationError(parsed)) return parsed;
    const { roleId } = parsed.data;

    if (id === session.userId) {
      return NextResponse.json(
        { success: false, error: 'You cannot change your own role' },
        { status: 400 }
      );
    }

    const role = await findTenantRole(tenantId, roleId);
    if (!role) return notFound('Role');

    const before = await findTenantAccount(tenantId, { id });
    if (!before) return notFound('User');
    const previousRole = (await findTenantRole(tenantId, before.roleId))?.name;

    const updated = await updateTenantAccount(tenantId, id, { roleId: role.id });
    if (!updated) return notFound('User');
    const { id: userId, roleId: _r, ...fields } = updated;
    const user = { _id: userId, ...fields, role: { _id: role.id, name: role.name, displayName: role.displayName } };

    // Sessions carry the role; force the user to sign in again with the new one.
    await revokeUserSessions(id);

    await createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId,
      action: 'permission_change',
      resource: 'user',
      resourceId: id,
      description: `Changed ${(user as { name?: string }).name ?? 'an account'}’s role to ${role.displayName || role.name}`,
      changes: [{ field: 'role', oldValue: previousRole, newValue: role.name }],
    });

    return NextResponse.json({ success: true, data: user });
  } catch (error: any) {
    console.error('Error updating user role:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update user role' },
      { status: 500 }
    );
  }
}
