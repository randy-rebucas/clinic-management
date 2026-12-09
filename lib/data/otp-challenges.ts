import 'server-only';

import { and, desc, eq, gt, lt, sql, type SQL } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { otpChallenges, type OTP_SCOPES } from '@/lib/db/schema';

/**
 * Phone-code challenges (Postgres): storage for lib/otp.ts, which owns the provider logic.
 * One live challenge per (scope, phone): starting a code replaces the last one.
 */

export type OtpScope = (typeof OTP_SCOPES)[number];
export type OtpProvider = 'local' | 'verify';

export type OtpChallengeSelector =
  | { scope: OtpScope; phone: string; purpose?: string; tenantId?: string }
  | { scope: OtpScope; patientId: string };

export type OtpChallengeRow = {
  id: string;
  phoneE164: string;
  provider: OtpProvider;
  codeHash: string | null;
  attempts: number;
  patientId: string | null;
};

/** Upsert the challenge for (scope, phone), resetting attempts. Null fields are cleared. */
export async function saveOtpChallenge(input: {
  scope: OtpScope;
  phone: string;
  provider: OtpProvider;
  codeHash: string | null;
  purpose: string | null;
  patientId: string | null;
  tenantId: string | null;
  expiresAt: Date;
}): Promise<void> {
  const values = {
    provider: input.provider,
    codeHash: input.codeHash,
    purpose: input.purpose,
    patientId: input.patientId,
    tenantId: input.tenantId,
    attempts: 0,
    expiresAt: input.expiresAt,
  };
  await getDb()
    .insert(otpChallenges)
    .values({ scope: input.scope, phoneE164: input.phone, ...values })
    .onConflictDoUpdate({
      target: [otpChallenges.scope, otpChallenges.phoneE164],
      set: { ...values, updatedAt: new Date() },
    });
}

/** Null when the selector names an id that can't exist (nothing matches). */
function selectorFilter(selector: OtpChallengeSelector): SQL | null {
  if ('patientId' in selector) {
    if (!isHexId(String(selector.patientId))) return null;
    return and(eq(otpChallenges.scope, selector.scope), eq(otpChallenges.patientId, String(selector.patientId)))!;
  }
  const parts: SQL[] = [eq(otpChallenges.scope, selector.scope), eq(otpChallenges.phoneE164, selector.phone)];
  if (selector.purpose) parts.push(eq(otpChallenges.purpose, selector.purpose));
  if (selector.tenantId) {
    if (!isHexId(String(selector.tenantId))) return null;
    parts.push(eq(otpChallenges.tenantId, String(selector.tenantId)));
  }
  return and(...parts)!;
}

const rowColumns = {
  id: otpChallenges.id,
  phoneE164: otpChallenges.phoneE164,
  provider: otpChallenges.provider,
  codeHash: otpChallenges.codeHash,
  attempts: sql<number>`coalesce(${otpChallenges.attempts}, 0)`.mapWith(Number),
  patientId: otpChallenges.patientId,
};

/**
 * Count one attempt on the newest live challenge with attempts left, and return it. The row is
 * locked while it is counted, so parallel guesses can't pass the limit.
 */
export async function claimOtpAttempt(selector: OtpChallengeSelector, maxAttempts: number, now = new Date()): Promise<OtpChallengeRow | null> {
  const filter = selectorFilter(selector);
  if (!filter) return null;
  const db = getDb();
  const target = db
    .select({ id: otpChallenges.id })
    .from(otpChallenges)
    .where(and(filter, gt(otpChallenges.expiresAt, now), lt(sql`coalesce(${otpChallenges.attempts}, 0)`, maxAttempts)))
    .orderBy(desc(otpChallenges.updatedAt))
    .limit(1)
    .for('update');
  const [row] = await db
    .update(otpChallenges)
    .set({ attempts: sql`coalesce(${otpChallenges.attempts}, 0) + 1` })
    .where(sql`${otpChallenges.id} = (${target})`)
    .returning(rowColumns);
  return row ?? null;
}

/** Delete the newest challenge for the selector (live or not) and return its attempt count. */
export async function dropOtpChallenge(selector: OtpChallengeSelector): Promise<{ attempts: number } | null> {
  const filter = selectorFilter(selector);
  if (!filter) return null;
  const db = getDb();
  const target = db.select({ id: otpChallenges.id }).from(otpChallenges).where(filter).orderBy(desc(otpChallenges.updatedAt)).limit(1);
  const [row] = await db
    .delete(otpChallenges)
    .where(sql`${otpChallenges.id} = (${target})`)
    .returning({ attempts: rowColumns.attempts });
  return row ?? null;
}

/** Spend a claimed challenge: deletes it only if no other attempt has counted on it since. */
export async function spendOtpChallenge(id: string, attempts: number): Promise<boolean> {
  const rows = await getDb()
    .delete(otpChallenges)
    .where(and(eq(otpChallenges.id, id), sql`coalesce(${otpChallenges.attempts}, 0) = ${attempts}`))
    .returning({ id: otpChallenges.id });
  return rows.length > 0;
}
