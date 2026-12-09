import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { deleteTenantPermission, getTenantPermission, updateTenantPermission } from '@/lib/data/roles';
import { isAdmin, refuseAccess, forgetGrantedPermissions } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';

// The owning user/role (and tenant) of a permission are fixed; only its content can change.
const updatePermissionSchema = z.object({
  resource: z.string().trim().min(1).max(100).optional(),
  actions: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
});

// GET single permission - admin only
export async function GET(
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
    if (!isValidId(id)) return notFound('Permission');

    const permission = await getTenantPermission(tenantId, id);

    if (!permission) return notFound('Permission');

    return NextResponse.json({ success: true, data: permission });
  } catch (error: any) {
    console.error('Error fetching permission:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch permission' },
      { status: 500 }
    );
  }
}

// PUT update permission - admin only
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
    if (!isValidId(id)) return notFound('Permission');

    const parsed = await parseBody(request, updatePermissionSchema);
    if (isValidationError(parsed)) return parsed;

    if (!(await updateTenantPermission(tenantId, id, parsed.data))) return notFound('Permission');
    forgetGrantedPermissions();
    const permission = await getTenantPermission(tenantId, id);

    return NextResponse.json({ success: true, data: permission });
  } catch (error: any) {
    console.error('Error updating permission:', error);
    if (error.name === 'ValidationError') {
      return NextResponse.json(
        { success: false, error: 'Invalid permission data' },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { success: false, error: 'Failed to update permission' },
      { status: 500 }
    );
  }
}

// DELETE permission - admin only
export async function DELETE(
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
    if (!isValidId(id)) return notFound('Permission');

    if (!(await deleteTenantPermission(tenantId, id))) return notFound('Permission');
    forgetGrantedPermissions();

    return NextResponse.json({ success: true, data: {} });
  } catch (error: any) {
    console.error('Error deleting permission:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete permission' },
      { status: 500 }
    );
  }
}
