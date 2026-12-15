import 'server-only';

import { and, asc, eq, inArray } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import {
  accountants,
  conversationMembers,
  conversations,
  medicalTechnologists,
  messages,
  nurses,
  permissions,
  receptionists,
  userPermissions,
  users,
} from '@/lib/db/schema';
import { ensureProfileAccount, sendAccountInvite, type PresetPassword, type ProfileAccountResult } from './profile-accounts';
import type { ProfileColumnKey } from './users';

export type { PresetPassword };
export type StaffAccountResult = ProfileAccountResult;

/**
 * Staff profiles (nurses, receptionists, accountants, medical technologists) and their login
 * accounts (Postgres). Replaces the profile models and their post-save hook for /admin/staff;
 * the account step is lib/data/profile-accounts.ts.
 */

export const STAFF_TABLES = {
  nurse: nurses,
  receptionist: receptionists,
  accountant: accountants,
  'medical-technologist': medicalTechnologists,
} as const;
export type StaffKind = keyof typeof STAFF_TABLES;

const PROFILE_KEY: Record<StaffKind, ProfileColumnKey> = {
  nurse: 'nurseProfile',
  receptionist: 'receptionistProfile',
  accountant: 'accountantProfile',
  'medical-technologist': 'medicalTechnologistProfile',
};

export const staffProfileKey = (kind: StaffKind) => PROFILE_KEY[kind];

/** Every column a staff page shows: all but internal notes and performance figures. */
export type StaffProfile = {
  id: string;
  tenantId: string | null;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  title: string | null;
  employeeId: string | null;
  department: string | null;
  specialization?: string | null;
  licenseNumber?: string | null;
  certification?: string | null;
  address: string | null;
  hireDate: Date | null;
  status: 'active' | 'inactive' | 'on-leave';
  createdAt: Date;
  updatedAt: Date;
} & Record<string, unknown>;

function strip<T extends Record<string, unknown>>(row: T): StaffProfile {
  const { internalNotes: _n, performanceMetrics: _m, ...rest } = row as Record<string, unknown>;
  return rest as StaffProfile;
}

export async function listStaffProfiles(tenantId: string, kind: StaffKind, limit: number, db: DbOrTx = getDb()): Promise<StaffProfile[]> {
  const t = STAFF_TABLES[kind];
  const rows = await db
    .select()
    .from(t)
    .where(eq(t.tenantId, tenantId))
    .orderBy(asc(t.lastName), asc(t.firstName))
    .limit(limit);
  return rows.map((r) => strip(r));
}

export async function getStaffProfile(tenantId: string, kind: StaffKind, id: string, db: DbOrTx = getDb()): Promise<StaffProfile | null> {
  if (!isHexId(id)) return null;
  const t = STAFF_TABLES[kind];
  const [row] = await db.select().from(t).where(and(eq(t.tenantId, tenantId), eq(t.id, id))).limit(1);
  return row ? strip(row) : null;
}

/** Set (value) or clear (null) profile fields. Returns the updated row, or null when not found. */
export async function updateStaffProfile(
  tenantId: string,
  kind: StaffKind,
  id: string,
  set: Record<string, unknown>,
  db: DbOrTx = getDb()
): Promise<StaffProfile | null> {
  if (!isHexId(id)) return null;
  const t = STAFF_TABLES[kind];
  if (Object.keys(set).length === 0) return getStaffProfile(tenantId, kind, id, db);
  const [row] = await db
    .update(t)
    .set(set as never)
    .where(and(eq(t.tenantId, tenantId), eq(t.id, id)))
    .returning();
  return row ? strip(row) : null;
}

/**
 * Remove a profile added by mistake, with its never-used account (the caller checked that) and
 * what others attached to that account: personal permissions, chat memberships, and the support
 * thread only it was in. Anything else naming the account throws a foreign key violation.
 */
export async function deleteStaffProfile(
  tenantId: string,
  kind: StaffKind,
  id: string,
  accountId: string | null,
  db: DbOrTx = getDb()
): Promise<void> {
  const t = STAFF_TABLES[kind];
  await db.transaction(async (tx) => {
    // The account points at the profile (FK), so it goes first.
    if (accountId) {
      // Held first, so nobody can add her to a chat or grant her a permission meanwhile.
      const [account] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.tenantId, tenantId), eq(users.id, accountId)))
        .for('update');
      if (account) {
        await tx.delete(userPermissions).where(eq(userPermissions.userId, account.id));
        await tx.delete(permissions).where(eq(permissions.userId, account.id));
        const left = await tx
          .delete(conversationMembers)
          .where(eq(conversationMembers.userId, account.id))
          .returning({ id: conversationMembers.conversationId });
        if (left.length) {
          const threads = await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(and(inArray(conversations.id, left.map((m) => m.id)), eq(conversations.kind, 'support')));
          const threadIds = threads.map((c) => c.id);
          if (threadIds.length) {
            await tx.delete(messages).where(inArray(messages.conversationId, threadIds));
            await tx.delete(conversations).where(inArray(conversations.id, threadIds));
          }
        }
        await tx.delete(users).where(eq(users.id, account.id));
      }
    }
    await tx.delete(t).where(and(eq(t.tenantId, tenantId), eq(t.id, id)));
  });
}

// ── Creating a staff member with their login account ─────────────────────────────────────

/**
 * Add a staff member and their login account in one transaction, then email the set-password
 * invite (new accounts without `preset` only). Throws on a duplicate profile email (23505).
 */
export async function createStaffMember(
  tenantId: string,
  kind: StaffKind,
  values: Record<string, unknown> & { firstName: string; lastName: string; email: string },
  options: { preset?: PresetPassword } = {},
  db: DbOrTx = getDb()
): Promise<{ profile: StaffProfile } & StaffAccountResult> {
  const t = STAFF_TABLES[kind];
  const result = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(t)
      .values({ ...values, id: newId(), tenantId } as never)
      .returning();
    const profile = strip(row as Record<string, unknown>);
    const account = await ensureProfileAccount(tx, {
      tenantId,
      profileKey: PROFILE_KEY[kind],
      roleName: kind,
      profile,
      preset: options.preset,
    });
    return { profile, ...account };
  });

  sendAccountInvite(tenantId, result);
  const { inviteToken: _t, ...rest } = result;
  return rest;
}
