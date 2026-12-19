import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { FOREIGN_KEY_VIOLATION, pgError } from '@/lib/db/errors';
import { deleteStaffProfile, getStaffProfile, staffProfileKey, updateStaffProfile, type StaffProfile } from '@/lib/data/staff';
import { findAccountByEmail, findTenantAccount, updateTenantAccount } from '@/lib/data/users';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { revokeUserSessions } from '@/app/lib/dal';
import { createAuditLog } from '@/lib/audit';
import { changeAccountStatus } from '@/lib/account-status';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zEmail, zPhone, zShortText } from '@/lib/api/validate';
import { STAFF_STATUS, STAFF_STATUSES, STAFF_TYPE, STAFF_TYPES, TYPE_FIELDS, isStaffType, type StaffType } from '@/lib/staff';
import { USER_STATUSES } from '@/lib/users';

/** The profile as the API returned it from Mongo: `_id` instead of `id`. */
const profileJson = ({ id, ...rest }: StaffProfile, staffType: StaffType) => ({ _id: id, ...rest, staffType });

/** Optional text: '' clears the field, absent leaves it alone. */
const clearable = (max: number) => z.preprocess((v) => (v === null ? '' : v), z.string().trim().max(max).optional());

const updateStaffSchema = z.object({
  staffType: z.enum(STAFF_TYPES),
  firstName: zShortText.min(1, 'First name is required').optional(),
  lastName: zShortText.min(1, 'Last name is required').optional(),
  email: zEmail.optional(),
  phone: zPhone.optional(),
  title: clearable(200),
  employeeId: clearable(200),
  department: clearable(200),
  specialization: clearable(200),
  licenseNumber: clearable(200),
  certification: clearable(200),
  address: clearable(500),
  hireDate: z.preprocess((v) => (v === null ? '' : v), z.union([z.literal(''), z.coerce.date()]).optional()),
  status: z.enum(STAFF_STATUSES).optional(),
  /** Change the linked login account's access in the same save (audited on the account). */
  account: z
    .object({ status: z.enum(USER_STATUSES), reason: z.string().trim().max(300).optional() })
    .optional(),
});

const COMMON_TEXT = ['employeeId', 'department', 'address'] as const;
/** Changes to these are recorded by name only, never their values. */
const PRIVATE_FIELDS = new Set(['address', 'phone', 'email']);

const comparable = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? ''));

async function adminContext() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return { error: ctx };
  if (!isAdmin(ctx.session)) return { error: await refuseAccess(ctx.session, 'Admin access required') };
  return { ctx };
}

/** GET /api/staff/:id?type=nurse — admin only. One profile and its login account. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { ctx, error } = await adminContext();
    if (error) return error;
    const { tenantId } = ctx;

    const { id } = await params;
    if (!isValidId(id)) return notFound('Staff member');
    const requested = request.nextUrl.searchParams.get('type');
    const types: StaffType[] = isStaffType(requested) ? [requested] : [...STAFF_TYPES];
    for (const type of types) {
      const staff = await getStaffProfile(tenantId, type, id);
      if (!staff) continue;
      const account = await findTenantAccount(tenantId, { profile: staffProfileKey(type), profileId: id });
      const user = account
        ? {
            _id: account.id,
            email: account.email,
            name: account.name,
            status: account.status,
            lastLogin: account.lastLogin,
            mustSetPassword: account.mustSetPassword,
            inviteExpiresAt: account.inviteExpiresAt,
          }
        : null;
      return NextResponse.json({ success: true, data: { staff: profileJson(staff, type), user } });
    }
    return notFound('Staff member');
  } catch (error) {
    console.error('Error fetching staff:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the staff member' }, { status: 500 });
  }
}

/**
 * PUT /api/staff/:id — admin only. Updates the profile; blank optional fields are cleared.
 * Name and email follow to the login account. Employment status no longer changes sign-in by
 * itself (it used to reopen suspended and closed accounts unaudited); pass `account` to do that.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { ctx, error } = await adminContext();
    if (error) return error;
    const { session, tenantId } = ctx;

    const { id } = await params;
    if (!isValidId(id)) return notFound('Staff member');

    const parsed = await parseBody(request, updateStaffSchema);
    if (isValidationError(parsed)) return parsed;
    const { staffType, account, ...input } = parsed.data;

    const profileKey = staffProfileKey(staffType);
    const before = (await getStaffProfile(tenantId, staffType, id)) as Record<string, unknown> | null;
    if (!before) return notFound('Staff member');

    if (input.email && input.email !== before.email) {
      const emailOwner = await findAccountByEmail(input.email);
      if (emailOwner && ((emailOwner.tenantId ?? '') !== tenantId || (emailOwner[profileKey] ?? '') !== id)) {
        return NextResponse.json({ success: false, error: 'That email address is already used by another account.' }, { status: 409 });
      }
    }

    const $set: Record<string, unknown> = {};
    const $unset: Record<string, ''> = {};
    for (const key of ['firstName', 'lastName', 'email', 'phone', 'status'] as const) {
      if (input[key] !== undefined) $set[key] = input[key];
    }
    // Only the fields this job's profile has; the others would be dropped by the model anyway.
    for (const key of [...COMMON_TEXT, ...TYPE_FIELDS[staffType]]) {
      const value = input[key];
      if (value === undefined) continue;
      if (value === '') $unset[key] = '';
      else $set[key] = value;
    }
    if (input.hireDate !== undefined) {
      if (input.hireDate === '') $unset.hireDate = '';
      else $set.hireDate = input.hireDate;
    }

    const changes = Object.keys({ ...$set, ...$unset })
      .filter((field) => comparable(before[field]) !== comparable($set[field]))
      .map((field) =>
        PRIVATE_FIELDS.has(field) ? { field } : { field, oldValue: before[field] ?? null, newValue: $set[field] ?? null }
      );

    const set: Record<string, unknown> = { ...$set, ...Object.fromEntries(Object.keys($unset).map((k) => [k, null])) };
    const updated = await updateStaffProfile(tenantId, staffType, id, set);
    if (!updated) return notFound('Staff member');
    const staff = updated as Record<string, unknown>;

    const name = `${staff.firstName} ${staff.lastName}`.trim();
    const userUpdate: Record<string, unknown> = {};
    if (input.email && input.email !== before.email) userUpdate.email = input.email;
    if (input.firstName !== undefined || input.lastName !== undefined) userUpdate.name = name;

    const user = await findTenantAccount(tenantId, { profile: profileKey, profileId: id });
    if (user && Object.keys(userUpdate).length) {
      await updateTenantAccount(tenantId, user.id, userUpdate as { name?: string; email?: string });
      // A new email address is a new sign-in identity; end sessions made with the old one.
      if (userUpdate.email) await revokeUserSessions(user.id);
    }

    if (changes.length) {
      await createAuditLog({
        userId: session.userId,
        userEmail: session.email,
        userRole: session.role,
        tenantId,
        action: 'update',
        resource: 'staff',
        resourceId: id,
        description:
          input.status && input.status !== before.status
            ? `Marked ${name} as ${STAFF_STATUS[input.status].label.toLowerCase()}`
            : `Updated ${name}’s staff details`,
        changes,
      });
    }

    let accountError: string | null = null;
    if (account) {
      if (!user) accountError = 'They have no sign-in account, so there was no access to change.';
      else {
        const result = await changeAccountStatus({
          tenantId,
          actor: { userId: session.userId, email: session.email, role: session.role },
          userId: user.id,
          status: account.status,
          reason: account.reason || undefined,
        });
        if (!result.ok) accountError = result.error;
      }
    }

    return NextResponse.json({
      success: true,
      data: { staff: profileJson(updated, staffType), changed: changes.length, accountError },
    });
  } catch (err) {
    console.error('Error updating staff:', err);
    const error = err as { code?: string; cause?: { code?: string }; name?: string } | null;
    if (error?.code === '23505' || error?.cause?.code === '23505') {
      return NextResponse.json({ success: false, error: 'Someone with this email is already on the staff list.' }, { status: 409 });
    }
    if (error?.name === 'ValidationError') {
      return NextResponse.json({ success: false, error: 'Some details aren’t valid. Check the form and try again.' }, { status: 400 });
    }
    return NextResponse.json({ success: false, error: 'Failed to save the staff member' }, { status: 500 });
  }
}

/**
 * DELETE /api/staff/:id?type=nurse — admin only. For someone added by mistake: removes the
 * profile and its never-used account. Anyone who has set a password or signed in may be named
 * on records, so they are marked inactive and their account closed instead (409).
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { ctx, error } = await adminContext();
    if (error) return error;
    const { session, tenantId } = ctx;

    const { id } = await params;
    if (!isValidId(id)) return notFound('Staff member');
    const staffType = request.nextUrl.searchParams.get('type');
    if (!isStaffType(staffType)) {
      return NextResponse.json({ success: false, error: 'Staff type is required' }, { status: 400 });
    }

    const staff = await getStaffProfile(tenantId, staffType, id);
    if (!staff) return notFound('Staff member');
    const name = `${staff.firstName} ${staff.lastName}`.trim();

    const user = await findTenantAccount(tenantId, { profile: staffProfileKey(staffType), profileId: id });
    if (user && user.id === session.userId) {
      return NextResponse.json({ success: false, error: 'You can’t remove your own profile.' }, { status: 400 });
    }
    if (user && (user.lastLogin || !user.mustSetPassword)) {
      return NextResponse.json(
        {
          success: false,
          error: `${name} has used their account, so their name may be on records here. Mark them inactive and close their sign-in instead.`,
        },
        { status: 409 }
      );
    }

    try {
      await deleteStaffProfile(tenantId, staffType, id, user?.id ?? null);
    } catch (error) {
      if (pgError(error)?.code !== FOREIGN_KEY_VIOLATION) throw error;
      return NextResponse.json(
        { success: false, error: `${name} is named on records here. Mark them inactive and close their sign-in instead.` },
        { status: 409 }
      );
    }
    if (user) await revokeUserSessions(user.id);

    await createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId,
      action: 'delete',
      resource: 'staff',
      resourceId: id,
      description: `Removed ${name} (${STAFF_TYPE[staffType].label.toLowerCase()}) from the staff list${user ? ' with their unused account' : ''}`,
    });

    return NextResponse.json({ success: true, data: { removed: id } });
  } catch (error) {
    console.error('Error deleting staff:', error);
    return NextResponse.json({ success: false, error: 'Failed to remove the staff member' }, { status: 500 });
  }
}
