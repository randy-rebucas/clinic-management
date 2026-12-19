/**
 * Creates (or refreshes) an activated medical-rep login for App Store / Google Play reviewers of
 * the eMedRoute app. Safe to run again: it resets the password and re-activates the account.
 *
 *   pnpm db:create-review-rep                                   # local database
 *   pnpm prod db:create-review-rep                              # production (asks y/N first)
 *   pnpm prod db:create-review-rep -- --password "<password>"   # choose the password
 *   pnpm prod db:create-review-rep -- --email other@example.com
 *
 * Reviewers can't receive our SMS codes, so the number is left unverified and the account signs
 * in with email + password (shown under "Text me a code" on the sign-in screen). The account is
 * marked paid as complimentary, with a one-year booking subscription, so no screen asks a
 * reviewer to pay.
 *
 * Writes the rows directly (Postgres, DATABASE_URL) on purpose: lib/data/reps.ts createRep would
 * email a set-password invite.
 */

import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
dotenv.config();

import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { closeDb, getDb } from '../lib/db';
import { newId } from '../lib/db/ids';
import { medicalRepresentatives, roles, users } from '../lib/db/schema';
import { STANDARD_ROLE } from '../lib/roles';

const DEFAULT_EMAIL = 'appreview@myclinicsoft.solutions';

/** DEFAULT_ROLE_PERMISSIONS['medical-representative'] in lib/permissions.ts (not importable here: it pulls in React). */
const REP_DEFAULT_PERMISSIONS = [
  { resource: 'doctors', actions: ['read'] },
  { resource: 'patients', actions: ['read'] },
  { resource: 'appointments', actions: ['read'] },
  { resource: 'medicines', actions: ['read'] },
  { resource: 'notifications', actions: ['read', 'update'] },
];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** 16 characters, letters and digits only, so it's easy to paste into the store consoles. */
function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(16);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

/** host[:port] / database, without credentials, for printing. */
function describePgUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host} / ${u.pathname.slice(1) || '(default db)'}`;
  } catch {
    return '(unrecognised URL)';
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set.');

  const email = (arg('email') ?? DEFAULT_EMAIL).trim().toLowerCase();
  const password = arg('password') ?? process.env.REVIEW_REP_PASSWORD ?? generatePassword();
  if (password.length < 8) throw new Error('The password must be at least 8 characters.');

  const now = new Date();
  const oneYear = new Date(now);
  oneYear.setFullYear(oneYear.getFullYear() + 1);
  const hash = await bcrypt.hash(password, 12);

  const outcome = await getDb().transaction(async (tx) => {
    // The tenant-less rep role, created as the first rep sign-up would.
    const standard = STANDARD_ROLE['medical-representative'];
    await tx
      .insert(roles)
      .values({
        tenantId: null,
        name: 'medical-representative',
        displayName: standard.displayName,
        description: standard.description,
        level: standard.level,
        isActive: true,
        defaultPermissions: REP_DEFAULT_PERMISSIONS,
      })
      .onConflictDoNothing();
    const [role] = await tx
      .select({ id: roles.id })
      .from(roles)
      .where(and(isNull(roles.tenantId), eq(roles.name, 'medical-representative')))
      .limit(1);
    if (!role) throw new Error('Could not find or create the medical-representative role.');

    // A clinic account with this email would be a different login; only the tenant-less one counts.
    const [existingUser] = await tx
      .select({ id: users.id, roleId: users.roleId, repId: users.medicalRepresentativeProfileId })
      .from(users)
      .where(and(eq(users.email, email), isNull(users.tenantId)))
      .limit(1);
    if (existingUser && existingUser.roleId !== role.id) {
      throw new Error(`${email} already belongs to a non-rep account. Use --email to pick another address.`);
    }

    const repFields = {
      firstName: 'App',
      lastName: 'Reviewer',
      email,
      company: 'MyClinicSoft Demo Pharma',
      territory: 'Metro Manila',
      title: 'Mr.',
      bio: 'Demo account for app store review.',
      status: 'active' as const,
      isActivated: true,
      activationDate: now,
      paymentStatus: 'completed' as const,
      paymentDate: now,
      paymentAmount: 0,
      paymentMethod: 'complimentary',
      paymentReference: 'app-store-review',
      subscriptionBillingCycle: 'yearly' as const,
      subscriptionExpiresAt: oneYear,
      updatedAt: now,
    };

    const [found] = existingUser?.repId
      ? await tx.select({ id: medicalRepresentatives.id }).from(medicalRepresentatives).where(eq(medicalRepresentatives.id, existingUser.repId))
      : await tx.select({ id: medicalRepresentatives.id }).from(medicalRepresentatives).where(eq(medicalRepresentatives.email, email));

    let repId: string;
    if (found) {
      repId = found.id;
      await tx
        .update(medicalRepresentatives)
        .set({ ...repFields, inviteDeferred: null, activationTokenHash: null, activationTokenExpiresAt: null, activationCheckoutId: null })
        .where(eq(medicalRepresentatives.id, repId));
    } else {
      repId = newId();
      await tx.insert(medicalRepresentatives).values({
        id: repId,
        ...repFields,
        phone: '09000000000', // placeholder, never verified: no SMS sign-in
        products: [],
        notificationsEnabled: true,
        emailNotifications: false,
        createdAt: now,
      });
    }

    const userSet = {
      name: 'App Reviewer',
      password: hash,
      roleId: role.id,
      status: 'active' as const,
      mustSetPassword: false,
      totpEnabled: false,
      medicalRepresentativeProfileId: repId,
      totpSecret: null,
      totpPendingSecret: null,
      inviteTokenHash: null,
      inviteExpiresAt: null,
      tempPassword: null,
      tempPasswordExpiresAt: null,
      updatedAt: now,
    };

    let userId: string;
    if (existingUser) {
      userId = existingUser.id;
      // New password: sign out any device still holding the old one.
      await tx
        .update(users)
        .set({ ...userSet, sessionVersion: sql`${users.sessionVersion} + 1` })
        .where(eq(users.id, userId));
    } else {
      userId = newId();
      await tx.insert(users).values({ id: userId, ...userSet, email, tenantId: null, sessionVersion: 0, createdAt: now });
    }
    await tx.update(medicalRepresentatives).set({ userId }).where(eq(medicalRepresentatives.id, repId));
    return existingUser ? 'refreshed' : 'created';
  });

  await closeDb();

  console.log(`\n✅  Review rep ${outcome} in ${describePgUrl(url)}`);
  console.log(`    email:    ${email}`);
  console.log(`    password: ${password}`);
  console.log(`    booking subscription until ${oneYear.toISOString().slice(0, 10)}`);
  console.log('    Sign in with email + password (not the texted code).\n');
}

main().catch(async (err) => {
  console.error(`❌  ${err instanceof Error ? err.message : err}`);
  await closeDb().catch(() => {});
  process.exit(1);
});
