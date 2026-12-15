import 'server-only';

import { and, asc, desc, eq, gte, isNull, ne, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { appointments, waitlistEntries } from '@/lib/db/schema';
import { createAppointment, nextAppointmentCode, type AppointmentRow, type AppointmentValues } from '@/lib/data/appointments';

/**
 * The clinic waitlist (Postgres). Replaces models/WaitlistEntry for the staff waitlist route and
 * the automatic fill of cancelled slots (lib/automations/waitlist-management.ts). The patient
 * app's own waitlist routes stay on Mongo until the patient app moves.
 */

const lower = (id: string) => id.toLowerCase();

export type WaitlistRow = typeof waitlistEntries.$inferSelect;

/**
 * Put the patient on the clinic's waitlist, or update their waiting entry (one per patient per
 * clinic: the partial unique index). The caller checked the patient and doctor are the clinic's.
 */
export async function upsertWaitingEntry(
  tenantId: string,
  patientId: string,
  values: { doctorId?: string | null; preferredDate?: Date | null; preferredTime?: string | null; priority: number },
  db: DbOrTx = getDb()
): Promise<WaitlistRow> {
  const set = {
    doctorId: values.doctorId ? lower(values.doctorId) : null,
    preferredDate: values.preferredDate ?? null,
    preferredTime: values.preferredTime ?? null,
    priority: values.priority,
  };
  const [row] = await db
    .insert(waitlistEntries)
    .values({ id: newId(), tenantId, patientId: lower(patientId), status: 'waiting', ...set })
    .onConflictDoUpdate({
      target: [waitlistEntries.tenantId, waitlistEntries.patientId],
      targetWhere: sql`${waitlistEntries.status} = 'waiting'`,
      set: { ...set, updatedAt: new Date() },
    })
    .returning();
  return row;
}

/** Take the patient off the clinic's waitlist; true when an entry was waiting. */
export async function removeWaitingEntries(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(lower(patientId))) return false;
  const rows = await db
    .update(waitlistEntries)
    .set({ status: 'removed', updatedAt: new Date() })
    .where(and(eq(waitlistEntries.tenantId, tenantId), eq(waitlistEntries.patientId, lower(patientId)), eq(waitlistEntries.status, 'waiting')))
    .returning({ id: waitlistEntries.id });
  return rows.length > 0;
}

export async function hasWaitingEntries(tenantId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db
    .select({ id: waitlistEntries.id })
    .from(waitlistEntries)
    .where(and(eq(waitlistEntries.tenantId, tenantId), eq(waitlistEntries.status, 'waiting')))
    .limit(1);
  return !!row;
}

const MATCH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Claim the best waiting entry for a freed slot: highest priority, then longest waiting, among the
 * first 50; not the cancelling patient; the same doctor when both name one; a preferred day within
 * 7 days of the slot. The entry is marked filled; null when none matched or all were taken.
 */
export async function claimWaitlistEntry(
  tenantId: string,
  slot: { patientId: string; doctorId: string | null; start: Date },
  db: DbOrTx = getDb()
): Promise<WaitlistRow | null> {
  const candidates = await db
    .select()
    .from(waitlistEntries)
    .where(and(eq(waitlistEntries.tenantId, tenantId), eq(waitlistEntries.status, 'waiting'), ne(waitlistEntries.patientId, slot.patientId)))
    .orderBy(desc(waitlistEntries.priority), asc(waitlistEntries.createdAt), asc(waitlistEntries.id))
    .limit(50);
  for (const entry of candidates) {
    if (entry.doctorId && slot.doctorId && entry.doctorId !== slot.doctorId) continue;
    if (entry.preferredDate && Math.abs(slot.start.getTime() - entry.preferredDate.getTime()) > MATCH_WINDOW_MS) continue;
    const [claimed] = await db
      .update(waitlistEntries)
      .set({ status: 'filled', filledAt: new Date(), updatedAt: new Date() })
      .where(and(eq(waitlistEntries.id, entry.id), eq(waitlistEntries.status, 'waiting')))
      .returning();
    if (claimed) return claimed;
  }
  return null;
}

/** A claimed entry that couldn't be booked goes back on the list (or off it, `status: 'removed'`). */
export async function releaseWaitlistEntry(id: string, status: 'waiting' | 'removed', db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(waitlistEntries)
    .set({ status, filledAt: null, updatedAt: new Date() })
    .where(and(eq(waitlistEntries.id, id), eq(waitlistEntries.status, 'filled'), isNull(waitlistEntries.filledAppointmentId)));
}

/**
 * Book the freed slot for the claimed entry's patient, in one transaction: the new appointment
 * (with the next code), the entry's link to it, and the cancelled appointment's `waitlistFilledBy`.
 */
export async function bookWaitlistFill(
  tenantId: string,
  entryId: string,
  cancelledId: string,
  values: AppointmentValues & { patientId: string },
  db: DbOrTx = getDb()
): Promise<AppointmentRow> {
  return db.transaction(async (tx) => {
    const row = await createAppointment(tenantId, { ...values, appointmentCode: await nextAppointmentCode(tenantId, tx) }, tx);
    await tx.update(waitlistEntries).set({ filledAppointmentId: row.id, updatedAt: new Date() }).where(eq(waitlistEntries.id, entryId));
    await tx
      .update(appointments)
      .set({ waitlistFilledById: row.id, updatedAt: new Date() })
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, cancelledId)));
    return row;
  });
}

// ── Cancelled appointments ───────────────────────────────────────────────────────────────

/** Cancellations updated since `since` not yet offered to the waitlist. */
export async function cancellationsToOffer(tenantId: string, since: Date, limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const rows = await db
    .select({ id: appointments.id })
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        eq(appointments.status, 'cancelled'),
        gte(appointments.updatedAt, since),
        isNull(appointments.waitlistProcessedAt)
      )
    )
    .orderBy(asc(appointments.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

/** Claim a cancellation for the waitlist, once (so reruns and the API trigger can't fill it twice). */
export async function claimCancellationForWaitlist(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(appointments)
    .set({ waitlistProcessedAt: new Date() })
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        eq(appointments.id, lower(id)),
        eq(appointments.status, 'cancelled'),
        isNull(appointments.waitlistProcessedAt)
      )
    )
    .returning({ id: appointments.id });
  return rows.length === 1;
}
