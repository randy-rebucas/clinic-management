import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  createTenantPermission,
  getTenantPermission,
  listTenantPermissions,
  roleInTenant,
  userInTenant,
} from '@/lib/data/roles';
import { isAdmin, refuseAccess, forgetGrantedPermissions } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId, asString } from '@/lib/api/validate';

const createPermissionSchema = z.object({
  user: zObjectId.optional(),
  role: zObjectId.optional(),
  resource: z.string().trim().min(1).max(100),
  actions: z.array(z.string().trim().min(1).max(50)).max(20),
});

// GET all permissions - admin only
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  if (!isAdmin(session)) {
    return refuseAccess(session, 'Admin access required');
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const userId = searchParams.get('userId');
    const roleId = searchParams.get('roleId');
    const resource = asString(searchParams.get('resource'));

    if (userId && !isValidId(userId)) return NextResponse.json({ success: true, data: [] });
    if (roleId && !isValidId(roleId)) return NextResponse.json({ success: true, data: [] });

    const permissions = await listTenantPermissions(tenantId, {
      userId: userId || undefined,
      roleId: roleId || undefined,
      resource: resource || undefined,
    });

    return NextResponse.json({ success: true, data: permissions });
  } catch (error: any) {
    console.error('Error fetching permissions:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch permissions' },
      { status: 500 }
    );
  }
}

// POST create permission - admin only
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  if (!isAdmin(session)) {
    return refuseAccess(session, 'Admin access required');
  }

  try {
    const parsed = await parseBody(request, createPermissionSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    if (!body.user && !body.role) {
      return NextResponse.json(
        { success: false, error: 'Either user or role must be provided' },
        { status: 400 }
      );
    }

    if (body.user && body.role) {
      return NextResponse.json(
        { success: false, error: 'Cannot assign permission to both user and role' },
        { status: 400 }
      );
    }

    if (body.user && !(await userInTenant(tenantId, body.user))) {
      return NextResponse.json({ success: false, error: 'User not found' }, { status: 404 });
    }
    if (body.role && !(await roleInTenant(tenantId, body.role))) {
      return NextResponse.json({ success: false, error: 'Role not found' }, { status: 404 });
    }

    const id = await createTenantPermission(
      tenantId,
      body.user ? { userId: body.user } : { roleId: body.role! },
      { resource: body.resource, actions: body.actions }
    );
    forgetGrantedPermissions();
    const permission = await getTenantPermission(tenantId, id);

    return NextResponse.json({ success: true, data: permission }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating permission:', error);
    if (error.name === 'ValidationError') {
      return NextResponse.json(
        { success: false, error: 'Invalid permission data' },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { success: false, error: 'Failed to create permission' },
      { status: 500 }
    );
  }
}
