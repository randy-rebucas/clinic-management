import 'server-only';
import { getOwnProfile, listOwnSignInActivity, loadAccountRow, OWN_PROFILE_FIELDS } from '@/lib/data/account';
import { createSession, revokeUserSessions, type SessionPayload } from '@/app/lib/dal';

/**
 * The signed-in staff member's own account: what /profile and /settings show and what
 * /api/account/* may change. Names and phone live on the role profile (Doctor, Nurse, …)
 * when there is one; User.name is kept in step with it.
 */

export const PROFILE_FIELDS = OWN_PROFILE_FIELDS;
export type ProfileField = (typeof OWN_PROFILE_FIELDS)[number];

/** Every staff profile requires a phone except Admin. */
export function profilePhoneRequired(field: ProfileField): boolean {
  return field !== 'adminProfile';
}

export interface AccountProfile {
  field: ProfileField;
  id: string;
  firstName: string;
  lastName: string;
  phone: string;
  title: string;
  phoneRequired: boolean;
}

export interface AccountActivity {
  id: string;
  action: 'login' | 'password_change';
  at: string;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface Account {
  id: string;
  name: string;
  email: string;
  roleName: string;
  roleLabel: string;
  clinicName: string | null;
  createdAt: string | null;
  totpEnabled: boolean;
  profile: AccountProfile | null;
  /** Set for doctors: their doctor record holds licences, hours and specialty. */
  doctorId: string | null;
}

export function profileFieldOf(user: object): ProfileField | null {
  return PROFILE_FIELDS.find((field) => !!(user as Record<string, unknown>)[field]) ?? null;
}

function roleLabel(role: { name?: string; displayName?: string } | null): string {
  if (role?.displayName) return role.displayName;
  const name = role?.name ?? 'staff';
  return name.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

export async function loadAccount(userId: string): Promise<Account | null> {
  const user = await loadAccountRow(userId);
  if (!user) return null;

  const field = profileFieldOf(user);
  let profile: AccountProfile | null = null;
  if (field) {
    const doc = await getOwnProfile(field, user[field]!);
    if (doc) {
      profile = {
        field,
        id: doc.id,
        firstName: doc.firstName ?? '',
        lastName: doc.lastName ?? '',
        phone: doc.phone ?? '',
        title: doc.title ?? '',
        phoneRequired: profilePhoneRequired(field),
      };
    }
  }

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    roleName: user.roleName ?? 'staff',
    roleLabel: roleLabel({ name: user.roleName, displayName: user.roleDisplayName }),
    clinicName: user.clinicDisplayName || user.clinicName || null,
    createdAt: user.createdAt ? user.createdAt.toISOString() : null,
    totpEnabled: !!user.totpEnabled,
    profile,
    doctorId: field === 'doctorProfile' && profile ? profile.id : null,
  };
}

/**
 * End every session for this user except the one making the request: bump the session
 * version, then hand this browser a fresh cookie carrying the new version.
 */
export async function signOutOtherSessions(session: SessionPayload): Promise<void> {
  await revokeUserSessions(session.userId);
  await createSession(session.userId, session.email, session.role, session.roleId, session.tenantId);
}

/** The user's own recent sign-ins and password changes, newest first. */
export async function loadAccountActivity(userId: string, limit = 8): Promise<AccountActivity[]> {
  const rows = await listOwnSignInActivity(userId, limit);
  return rows.map((r) => ({
    id: r.id,
    action: r.action as AccountActivity['action'],
    at: r.at.toISOString(),
    ipAddress: r.ipAddress || null,
    userAgent: r.userAgent || null,
  }));
}
