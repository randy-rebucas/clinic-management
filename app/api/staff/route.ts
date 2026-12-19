import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createStaffMember, listStaffProfiles, staffProfileKey, type StaffProfile } from '@/lib/data/staff';
import { findAccountByEmail, listAccountsForProfiles, type TenantAccount } from '@/lib/data/users';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { createAuditLog } from '@/lib/audit';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zEmail, zPhone, zShortText } from '@/lib/api/validate';
import { checkSubscriptionLimit } from '@/lib/subscription-limits';
import { STAFF_STATUSES, STAFF_TYPE, STAFF_TYPES, isStaffStatus, type StaffRow, type StaffType } from '@/lib/staff';
import type { UserStatus } from '@/lib/users';
import bcrypt from 'bcryptjs';
import { generateTempPassword, tempPasswordExpired } from '@/lib/user-invite';
import { decryptData, encryptData } from '@/lib/encryption';

/** A staff roster is small; the page loads it whole and filters on the client. */
const MAX_PER_TYPE = 500;

const optionalText = z.preprocess((v) => (v === '' || v === null ? undefined : v), zShortText.optional());
const optionalDate = z.preprocess(
  (v) => (v === '' || v === null ? undefined : v),
  z.coerce.date().optional()
);

const createStaffSchema = z.object({
  staffType: z.enum(STAFF_TYPES),
  firstName: zShortText.min(1, 'First name is required'),
  lastName: zShortText.min(1, 'Last name is required'),
  email: zEmail,
  phone: zPhone,
  employeeId: optionalText,
  department: optionalText,
  specialization: optionalText,
  licenseNumber: optionalText,
  certification: optionalText,
  title: optionalText,
  address: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.string().trim().max(500).optional()),
  hireDate: optionalDate,
  status: z.enum(STAFF_STATUSES).optional(),
  /**
   * invite (default): email a set-password link. temp-password: generate a temporary password so they
   * can sign in now, without the email; admins read it off the staff list until the person changes it.
   */
  access: z.enum(['invite', 'temp-password']).optional(),
});

type LeanAccount = TenantAccount & { tempPassword?: string | null; tempPasswordExpiresAt?: Date | null };

/** The temporary password in readable form, or null if there is none, it expired, or it can't be decrypted. */
function openTempPassword(sealed: unknown, expiresAt: unknown): string | null {
  if (typeof sealed !== 'string' || !sealed || tempPasswordExpired(expiresAt)) return null;
  try {
    return decryptData(sealed);
  } catch {
    return null;
  }
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null);

function toRow(type: StaffType, p: StaffProfile, account: LeanAccount | null | undefined): StaffRow {
  return {
    _id: p.id,
    staffType: type,
    firstName: String(p.firstName ?? ''),
    lastName: String(p.lastName ?? ''),
    email: String(p.email ?? ''),
    phone: String(p.phone ?? ''),
    title: text(p.title),
    employeeId: text(p.employeeId),
    department: text(p.department),
    specialization: text(p.specialization),
    licenseNumber: text(p.licenseNumber),
    certification: text(p.certification),
    address: text(p.address),
    hireDate: iso(p.hireDate),
    status: isStaffStatus(p.status) ? p.status : 'active',
    createdAt: iso(p.createdAt) ?? new Date(0).toISOString(),
    account: account
      ? {
          userId: account.id,
          status: (account.status === 'suspended' || account.status === 'inactive' ? account.status : 'active') as UserStatus,
          mustSetPassword: !!account.mustSetPassword,
          inviteExpiresAt: iso(account.inviteExpiresAt),
          lastLogin: iso(account.lastLogin),
          tempPassword: openTempPassword(account.tempPassword, account.tempPasswordExpiresAt),
        }
      : null,
  };
}

/**
 * GET /api/staff — admin only. Every nurse, receptionist and accountant in the clinic, each
 * with the state of their login account. `truncated` is true if a job has more than 500.
 */
export async function GET() {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    const { session, tenantId } = ctx;
    // Names, emails, phones and addresses of every employee: administrators only.
    if (!isAdmin(session)) return refuseAccess(session, 'Admin access required');

    const profiles = await Promise.all(STAFF_TYPES.map((type) => listStaffProfiles(tenantId, type, MAX_PER_TYPE + 1)));
    const truncated = profiles.some((list) => list.length > MAX_PER_TYPE);
    const lists = profiles.map((list) => list.slice(0, MAX_PER_TYPE));

    const accounts = await Promise.all(
      STAFF_TYPES.map((type, i) => listAccountsForProfiles(tenantId, staffProfileKey(type), lists[i].map((p) => p.id)))
    );
    const byProfile = new Map<string, LeanAccount>();
    STAFF_TYPES.forEach((type, i) => {
      for (const a of accounts[i]) {
        const ref = a[staffProfileKey(type)];
        if (ref) byProfile.set(`${type}:${ref}`, a);
      }
    });

    const rows = STAFF_TYPES.flatMap((type, i) => lists[i].map((p) => toRow(type, p, byProfile.get(`${type}:${p.id}`))));
    return NextResponse.json({ success: true, data: rows, truncated });
  } catch (error) {
    console.error('Error fetching staff:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the staff list' }, { status: 500 });
  }
}

/**
 * POST /api/staff — admin only. Adds a profile; the model's save hook makes the login account
 * and emails a set-password invite (or links an account this clinic already has for that email).
 * With access 'temp-password', a new account gets a generated temporary password instead and can sign
 * in at once, no email needed; it's returned here and on GET until the person changes it.
 */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    const { session, tenantId } = ctx;

    if (!isAdmin(session)) return refuseAccess(session, 'Only administrators can add staff');

    const parsed = await parseBody(request, createStaffSchema);
    if (isValidationError(parsed)) return parsed;
    const { staffType, access, ...staffData } = parsed.data;
    const useTempPassword = access === 'temp-password';

    const limitCheck = await checkSubscriptionLimit(tenantId, 'createUser');
    if (!limitCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: limitCheck.reason || 'The plan’s account limit is reached, so no one else can be added.',
          limit: limitCheck.limit,
          current: limitCheck.current,
          remaining: limitCheck.remaining,
        },
        { status: 403 }
      );
    }

    // The model's post-save hook links an existing User by email; never let that reach
    // an account that belongs to another clinic.
    const existingUser = await findAccountByEmail(staffData.email);
    if (existingUser && (existingUser.tenantId ?? '') !== tenantId) {
      return NextResponse.json({ success: false, error: 'That email address is already used by another account.' }, { status: 409 });
    }

    let preset: { passwordHash: string; sealed: string } | undefined;
    if (useTempPassword) {
      const temp = generateTempPassword();
      preset = { passwordHash: await bcrypt.hash(temp, 12), sealed: encryptData(temp) };
    }
    // Profile and login account in one transaction (this was the profile model's save hook).
    const { profile: staff, account, created } = await createStaffMember(tenantId, staffType, staffData, { preset });
    const user: LeanAccount | null = account
      ? { ...account, ...(created && preset ? { tempPassword: preset.sealed, tempPasswordExpiresAt: null } : {}) }
      : null;

    const name = `${staffData.firstName} ${staffData.lastName}`;
    await createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId,
      action: 'create',
      resource: 'staff',
      resourceId: staff.id,
      description: `Added ${name} as ${STAFF_TYPE[staffType].label.toLowerCase()}`,
      metadata: { staffType, account: user ? user.id : null, tempPassword: useTempPassword },
    });

    const row = toRow(staffType, staff, user);
    // An account the clinic already had keeps its own password; the temporary one only applies to a new account.
    const accountState = !user
      ? 'none'
      : user.mustSetPassword
        ? 'invited'
        : useTempPassword && created
          ? 'temp-password'
          : 'linked';
    return NextResponse.json(
      {
        success: true,
        data: {
          staff: row,
          // invited: a new account waiting for its owner to set a password; temp-password: a new account with a
          // generated temporary password (in staff.account.tempPassword); linked: an account this clinic already had.
          account: accountState,
        },
      },
      { status: 201 }
    );
  } catch (err) {
    console.error('Error creating staff:', err);
    const error = err as { code?: string; cause?: { code?: string }; name?: string } | null;
    if (error?.code === '23505' || error?.cause?.code === '23505') {
      return NextResponse.json({ success: false, error: 'Someone with this email is already on the staff list.' }, { status: 409 });
    }
    if (error?.name === 'ValidationError') {
      return NextResponse.json({ success: false, error: 'Some details aren’t valid. Check the form and try again.' }, { status: 400 });
    }
    return NextResponse.json({ success: false, error: 'Failed to add the staff member' }, { status: 500 });
  }
}
