import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { findTenantRole } from '@/lib/data/roles';
import { createTenantUser, findAccountByEmail, linkedProfile, listTenantUsers } from '@/lib/data/users';
import { IDLE_DAYS } from '@/lib/admin-overview.shared';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zEmail, zObjectId } from '@/lib/api/validate';
import { checkSubscriptionLimit } from '@/lib/subscription-limits';
import { validatePasswordPolicy } from '@/lib/user-invite';
import { USER_STATUSES, isUserShow, isUserSort, type UserRow, type UserStatus } from '@/lib/users';

const createUserSchema = z.object({
  name: z.string().trim().min(2).max(200),
  email: zEmail,
  password: z.string().min(8).max(200),
  role: zObjectId,
  status: z.enum(USER_STATUSES).optional(),
});

// GET /api/users - Get all users
export async function GET(request: NextRequest) {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    const { session, tenantId } = ctx;

    if (!isAdmin(session)) {
      return refuseAccess(session, 'Admin access required', 'users');
    }

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    const role = searchParams.get('role');
    const search = searchParams.get('search');
    const show = searchParams.get('show');
    const sort = searchParams.get('sort');
    const page = Math.max(1, parseInt(searchParams.get('page') || '1') || 1);
    const limit = Math.min(500, Math.max(1, parseInt(searchParams.get('limit') || '50') || 50));
    const skip = (page - 1) * limit;

    if (role && !isValidId(role)) {
      return NextResponse.json({ success: true, data: [], pagination: { page, limit, total: 0, pages: 0 } });
    }

    const { rows: users, total } = await listTenantUsers(tenantId, {
      status: status && (USER_STATUSES as readonly string[]).includes(status) ? (status as UserStatus) : undefined,
      show: isUserShow(show) ? { filter: show, idleDays: IDLE_DAYS } : undefined,
      roleId: role || undefined,
      search: search?.trim() || undefined,
      sort: isUserSort(sort) ? sort : 'name',
      page,
      limit,
    });

    const rows: UserRow[] = users.map((u) => ({
      _id: u.id,
      name: u.name,
      email: u.email,
      role: u.role ? { _id: u.role.id, name: u.role.name, displayName: u.role.displayName } : null,
      status: u.status,
      mustSetPassword: u.mustSetPassword,
      inviteExpiresAt: u.inviteExpiresAt ? u.inviteExpiresAt.toISOString() : null,
      totpEnabled: u.totpEnabled,
      lastLogin: u.lastLogin ? u.lastLogin.toISOString() : null,
      createdAt: u.createdAt.toISOString(),
      profile: linkedProfile(u),
    }));

    return NextResponse.json({
      success: true,
      data: rows,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    console.error('Error fetching users:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch users' }, { status: 500 });
  }
}

// POST /api/users - Create a new user (admin only)
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    const { session, tenantId } = ctx;

    if (!isAdmin(session)) {
      return refuseAccess(session, 'Admin access required', 'users');
    }

    const parsed = await parseBody(request, createUserSchema);
    if (isValidationError(parsed)) return parsed;
    const { name, email, password, role, status } = parsed.data;

    const passwordErrors = validatePasswordPolicy(password, { email, name });
    if (passwordErrors.length > 0) {
      return NextResponse.json({ success: false, error: passwordErrors.join(' ') }, { status: 400 });
    }

    const limitCheck = await checkSubscriptionLimit(tenantId, 'createUser');
    if (!limitCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: limitCheck.reason || 'Subscription limit exceeded',
          limit: limitCheck.limit,
          current: limitCheck.current,
          remaining: limitCheck.remaining,
        },
        { status: 403 }
      );
    }

    const existingUser = await findAccountByEmail(email);
    if (existingUser) {
      return NextResponse.json({ success: false, error: 'User with this email already exists' }, { status: 400 });
    }

    const roleDoc = await findTenantRole(tenantId, role);
    if (!roleDoc) {
      return NextResponse.json({ success: false, error: 'Invalid role' }, { status: 400 });
    }

    const bcrypt = await import('bcryptjs');
    const hashedPassword = await bcrypt.hash(password, 10);

    const created = await createTenantUser({
      tenantId,
      name,
      email,
      passwordHash: hashedPassword,
      roleId: roleDoc.id,
      status: status || 'active',
    });
    const { id: newUserId, roleId: newRoleId, ...fields } = created;
    const userObj = { _id: newUserId, ...fields, role: newRoleId };

    return NextResponse.json({
      success: true,
      data: userObj,
      message: 'User created successfully',
    }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating user:', error);
    if (error?.code === '23505' || error?.cause?.code === '23505') {
      return NextResponse.json({ success: false, error: 'User with this email already exists' }, { status: 400 });
    }
    return NextResponse.json({ success: false, error: 'Failed to create user' }, { status: 500 });
  }
}
