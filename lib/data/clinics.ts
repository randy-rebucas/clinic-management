import 'server-only';

import { eq, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { admins, settings, tenants, users } from '@/lib/db/schema';
import type { TenantAddress } from '@/lib/db/schema';
import { createStandardRole } from '@/lib/standard-roles';
import type { StandardRole } from '@/lib/roles';
import { generateInviteToken, inviteUpdate, randomUnusablePasswordHash } from '@/lib/user-invite';
import { PH_DEFAULTS, formatClinicAddress, formatPhPhone } from '@/lib/tenant-onboarding';

/**
 * A new clinic (Postgres): the clinic record, its standard roles with their access, the admin's
 * login and admin profile, and its settings, in one transaction. Replaces the step-by-step Mongo
 * writes (and the manual rollback) of app/api/tenants/onboard and scripts/onboard-tenant.ts.
 */

/** The roles every new clinic gets (medical representatives join through the rep app). */
export const CLINIC_ROLES: StandardRole[] = ['admin', 'doctor', 'nurse', 'receptionist', 'accountant', 'medical-technologist'];

export type NewClinic = {
  name: string;
  subdomain: string;
  displayName?: string;
  email?: string;
  /** Normalized (lib/tenant-onboarding normalizePhPhone). */
  phone?: string;
  address: TenantAddress;
  dateFormat: string;
  trialDays: number;
  admin: {
    name: string;
    email: string;
    phone?: string;
    /** Sign in with this (bcrypt) right away; otherwise a set-password invite is made. */
    passwordHash?: string;
  };
};

export type NewClinicResult =
  | { ok: true; tenantId: string; adminUserId: string; adminProfileId: string; inviteToken: string | null }
  | { ok: false; reason: 'email-in-use' | 'subdomain-taken' };

/** Whether any login, in any clinic, has this email. */
export async function emailHasAccount(email: string, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, email.toLowerCase().trim())).limit(1);
  return !!row;
}

export async function createClinic(input: NewClinic, db: DbOrTx = getDb()): Promise<NewClinicResult> {
  const adminEmail = input.admin.email.toLowerCase().trim();
  try {
    return await db.transaction(async (tx) => {
      // Logins are unique per clinic only, so two sign-ups with one email are serialised here;
      // the check below is then the authoritative one (Mongo used an atomic upsert on email).
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`clinic-signup:${adminEmail}`}))`);
      if (await emailHasAccount(adminEmail, tx)) return { ok: false as const, reason: 'email-in-use' as const };

      const tenantId = newId();
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + input.trialDays);
      await tx.insert(tenants).values({
        id: tenantId,
        name: input.name.trim(),
        subdomain: input.subdomain.toLowerCase().trim(),
        displayName: input.displayName?.trim() || null,
        email: input.email?.toLowerCase().trim() || null,
        phone: input.phone || null,
        address: input.address,
        status: 'active',
        settings: { timezone: PH_DEFAULTS.timezone, currency: PH_DEFAULTS.currency, dateFormat: input.dateFormat },
        subscriptionPlan: 'trial',
        subscriptionStatus: 'active',
        subscriptionExpiresAt: expiresAt,
      });

      // Every clinic gets its own role rows; shared roles are never re-assigned to a clinic.
      let adminRoleId = '';
      for (const name of CLINIC_ROLES) {
        const { role } = await createStandardRole(tenantId, name, {}, tx);
        if (name === 'admin') adminRoleId = role.id;
      }

      const parts = input.admin.name.trim().split(/\s+/);
      const adminProfileId = newId();
      await tx.insert(admins).values({
        id: adminProfileId,
        tenantId,
        firstName: parts[0] || 'Admin',
        lastName: parts.slice(1).join(' ') || 'User',
        email: adminEmail,
        phone: input.admin.phone || null,
        department: 'Administration',
        accessLevel: 'full',
        status: 'active',
      });

      let inviteToken: string | null = null;
      let credentials: Partial<typeof users.$inferInsert>;
      if (input.admin.passwordHash) {
        credentials = { password: input.admin.passwordHash, mustSetPassword: false };
      } else {
        // Unusable until its owner sets a password from the emailed link, which also proves they
        // hold the address.
        const invite = generateInviteToken();
        inviteToken = invite.token;
        credentials = { password: await randomUnusablePasswordHash(), mustSetPassword: true, ...inviteUpdate(invite) };
      }
      const adminUserId = newId();
      await tx.insert(users).values({
        id: adminUserId,
        tenantId,
        name: input.admin.name.trim(),
        email: adminEmail,
        password: credentials.password!,
        ...credentials,
        roleId: adminRoleId,
        adminProfileId,
        status: 'active',
      } as typeof users.$inferInsert);

      const name = input.displayName?.trim() || input.name.trim();
      await tx.insert(settings).values({
        id: newId(),
        tenantId,
        clinicName: name,
        clinicAddress: formatClinicAddress(input.address),
        clinicPhone: input.phone ? formatPhPhone(input.phone) : '',
        clinicEmail: input.email?.toLowerCase().trim() || '',
        generalSettings: {
          timezone: PH_DEFAULTS.timezone,
          dateFormat: input.dateFormat,
          timeFormat: '12h',
          itemsPerPage: 20,
          enableAuditLog: true,
          sessionTimeoutMinutes: 480,
        },
        billingSettings: {
          currency: PH_DEFAULTS.currency,
          taxRate: 0,
          paymentTerms: 30,
          lateFeePercentage: 0,
          invoicePrefix: 'INV',
          allowPartialPayments: true,
        },
      });

      return { ok: true as const, tenantId, adminUserId, adminProfileId, inviteToken };
    });
  } catch (error) {
    // Another sign-up took the subdomain between the check and the insert.
    const pg = pgError(error);
    if (pg?.code === UNIQUE_VIOLATION && pg.constraint === 'tenants_subdomain_uq') return { ok: false, reason: 'subdomain-taken' };
    throw error;
  }
}
