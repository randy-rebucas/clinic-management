import 'server-only';

import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { smsMessages, smsPreferences, smsUsage } from '@/lib/db/schema';

/**
 * Texts: the send log (`sms_messages`), each clinic's monthly segment count (`sms_usage`) and
 * per-number opt-outs and promo consent (`sms_preferences`). Replaces models/SmsMessage,
 * SmsUsage and SmsPreference.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);

// ---------------------------------------------------------------------------------------------
// Send log
// ---------------------------------------------------------------------------------------------

export type SmsLogInsert = typeof smsMessages.$inferInsert;

export async function insertSmsLog(row: Omit<SmsLogInsert, 'id'> & { id?: string }, db: DbOrTx = getDb()): Promise<void> {
  await db.insert(smsMessages).values({
    ...row,
    id: row.id ?? newId(),
    tenantId: hex(row.tenantId),
    patientId: hex(row.patientId),
  });
}

/** Twilio's failure callback: record the status and error code on the logged text. */
export async function markSmsFailed(id: string, status: 'failed' | 'undelivered', errorCode: string | null, db: DbOrTx = getDb()): Promise<void> {
  const sid = hex(id);
  if (!sid) return;
  await db.update(smsMessages).set({ status, errorCode }).where(eq(smsMessages.id, sid));
}

// ---------------------------------------------------------------------------------------------
// Monthly usage
// ---------------------------------------------------------------------------------------------

/**
 * Spend `segments` of the clinic's month in one statement: the first text of a month creates
 * the row; after that the update applies only while the total stays within `limit`. Returns
 * false when the month is full.
 */
export async function reserveSmsSegments(tenantId: string, month: string, segments: number, limit: number, db: DbOrTx = getDb()): Promise<boolean> {
  const tid = hex(tenantId);
  if (!tid) throw new Error('Invalid clinic id');
  const rows = await db
    .insert(smsUsage)
    .values({ id: newId(), tenantId: tid, month, segments })
    .onConflictDoUpdate({
      target: [smsUsage.tenantId, smsUsage.month],
      set: { segments: sql`coalesce(${smsUsage.segments}, 0) + ${segments}` },
      setWhere: sql`coalesce(${smsUsage.segments}, 0) + ${segments} <= ${limit}`,
    })
    .returning({ id: smsUsage.id });
  return rows.length > 0;
}

/** Count segments without a limit (log-only mode lets an over-quota text through). */
export async function addSmsSegments(tenantId: string, month: string, segments: number, db: DbOrTx = getDb()): Promise<void> {
  const tid = hex(tenantId);
  if (!tid) return;
  await db
    .insert(smsUsage)
    .values({ id: newId(), tenantId: tid, month, segments })
    .onConflictDoUpdate({ target: [smsUsage.tenantId, smsUsage.month], set: { segments: sql`coalesce(${smsUsage.segments}, 0) + ${segments}` } });
}

/** Give back the segments of a text Twilio refused (never below zero). */
export async function refundSmsSegments(tenantId: string, month: string, segments: number, db: DbOrTx = getDb()): Promise<void> {
  const tid = hex(tenantId);
  if (!tid) return;
  await db
    .update(smsUsage)
    .set({ segments: sql`greatest(coalesce(${smsUsage.segments}, 0) - ${segments}, 0)` })
    .where(and(eq(smsUsage.tenantId, tid), eq(smsUsage.month, month)));
}

export async function smsSegmentsUsed(tenantId: string, month: string, db: DbOrTx = getDb()): Promise<number> {
  const tid = hex(tenantId);
  if (!tid) return 0;
  const [row] = await db
    .select({ segments: smsUsage.segments })
    .from(smsUsage)
    .where(and(eq(smsUsage.tenantId, tid), eq(smsUsage.month, month)))
    .limit(1);
  return row?.segments ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Opt-outs and promo consent
// ---------------------------------------------------------------------------------------------

export type SmsPreferenceSource = (typeof smsPreferences.$inferSelect)['source'];

/** The numbers a clinic must respect: its own rows, and every-clinic opt-outs. */
export async function clinicSmsPreferences(tenantId: string, db: DbOrTx = getDb()) {
  const tid = hex(tenantId);
  if (!tid) return [];
  return db
    .select({ phoneE164: smsPreferences.phoneE164, optedOut: smsPreferences.optedOut, promoOptIn: smsPreferences.promoOptIn })
    .from(smsPreferences)
    .where(or(eq(smsPreferences.tenantId, tid), and(isNull(smsPreferences.tenantId), eq(smsPreferences.optedOut, true))));
}

/** Set a number's opt-out and/or promo consent for one clinic, or every clinic (`tenantId` null). */
export async function upsertSmsPreference(
  change: { phone: string; tenantId: string | null; optedOut?: boolean; promoOptIn?: boolean; source: SmsPreferenceSource },
  db: DbOrTx = getDb()
): Promise<void> {
  const tenantId = change.tenantId ? hex(change.tenantId) : null;
  const set: Partial<typeof smsPreferences.$inferInsert> & { source: SmsPreferenceSource } = { source: change.source, updatedAt: new Date() };
  if (change.optedOut !== undefined) set.optedOut = change.optedOut;
  if (change.promoOptIn !== undefined) set.promoOptIn = change.promoOptIn;
  await db
    .insert(smsPreferences)
    .values({ id: newId(), phoneE164: change.phone, tenantId, ...set })
    .onConflictDoUpdate({ target: [smsPreferences.phoneE164, smsPreferences.tenantId], set });
}

export async function getSmsPreferenceRow(phone: string, tenantId: string | null, db: DbOrTx = getDb()) {
  const tid = tenantId ? hex(tenantId) : null;
  const [row] = await db
    .select({ optedOut: smsPreferences.optedOut, promoOptIn: smsPreferences.promoOptIn })
    .from(smsPreferences)
    .where(and(eq(smsPreferences.phoneE164, phone), tid ? eq(smsPreferences.tenantId, tid) : isNull(smsPreferences.tenantId)))
    .limit(1);
  return row ?? null;
}

/** Delete send-log rows written before `before` (Mongo kept them 60 days with a TTL index). */
export async function deleteOldSmsMessages(before: Date, db: DbOrTx = getDb()): Promise<number> {
  const rows = await db.delete(smsMessages).where(lt(smsMessages.createdAt, before)).returning({ id: smsMessages.id });
  return rows.length;
}
