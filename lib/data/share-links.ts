import 'server-only';

import { and, count, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { healthSummaryShareLinks } from '@/lib/db/schema';

/**
 * Health-summary share links (lib/health-summary-share.ts). Replaces
 * models/HealthSummaryShareLink. Rows come back with the Mongo field names.
 */

export type ShareLinkDoc = {
  _id: string;
  patient: string;
  tid?: string;
  sharedBy?: string;
  account?: string;
  label?: string;
  expiresAt: Date;
  revokedAt: Date | null;
  accessCount: number;
  lastAccessedAt: Date | null;
  createdAt: Date;
};

type Row = typeof healthSummaryShareLinks.$inferSelect;
const hex = (id: unknown): string | null => (isHexId(String(id ?? '').toLowerCase()) ? String(id).toLowerCase() : null);

function shareLinkDoc(row: Row): ShareLinkDoc {
  return {
    _id: row.id,
    patient: row.patientId,
    ...(row.tid ? { tid: row.tid } : {}),
    ...(row.sharedById ? { sharedBy: row.sharedById } : {}),
    ...(row.accountId ? { account: row.accountId } : {}),
    ...(row.label ? { label: row.label } : {}),
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    accessCount: row.accessCount,
    lastAccessedAt: row.lastAccessedAt,
    createdAt: row.createdAt,
  };
}

/** Live links (unrevoked, unexpired) made for this record. */
export async function countLiveShareLinks(patientId: string, now: Date, db: DbOrTx = getDb()): Promise<number> {
  const pid = hex(patientId);
  if (!pid) return 0;
  const [row] = await db
    .select({ n: count() })
    .from(healthSummaryShareLinks)
    .where(and(eq(healthSummaryShareLinks.patientId, pid), isNull(healthSummaryShareLinks.revokedAt), gt(healthSummaryShareLinks.expiresAt, now)));
  return row?.n ?? 0;
}

export async function insertShareLink(
  values: { tokenHash: string; patientId: string; tid?: string | null; sharedById?: string | null; accountId?: string | null; label?: string; expiresAt: Date },
  db: DbOrTx = getDb()
): Promise<ShareLinkDoc> {
  const [row] = await db
    .insert(healthSummaryShareLinks)
    .values({
      id: newId(),
      tokenHash: values.tokenHash,
      patientId: hex(values.patientId)!,
      tid: hex(values.tid),
      sharedById: hex(values.sharedById),
      accountId: hex(values.accountId),
      label: values.label ?? null,
      expiresAt: values.expiresAt,
      accessCount: 0,
    })
    .returning();
  return shareLinkDoc(row);
}

/** Live links and those revoked or expired since `since`, newest first. */
export async function listShareLinksSince(patientId: string, since: Date, limit: number, db: DbOrTx = getDb()): Promise<ShareLinkDoc[]> {
  const pid = hex(patientId);
  if (!pid) return [];
  const rows = await db
    .select()
    .from(healthSummaryShareLinks)
    .where(
      and(
        eq(healthSummaryShareLinks.patientId, pid),
        or(
          and(isNull(healthSummaryShareLinks.revokedAt), gt(healthSummaryShareLinks.expiresAt, since)),
          gt(healthSummaryShareLinks.revokedAt, since)
        )
      )
    )
    .orderBy(desc(healthSummaryShareLinks.createdAt), desc(healthSummaryShareLinks.id))
    .limit(limit);
  return rows.map(shareLinkDoc);
}

/**
 * Revoke one of this patient's links. An already revoked link comes back unchanged
 * (`changed: false`); null when the id isn't one of theirs.
 */
export async function revokeOwnShareLink(
  patientId: string,
  id: string,
  now: Date,
  db: DbOrTx = getDb()
): Promise<{ link: ShareLinkDoc; changed: boolean } | null> {
  const pid = hex(patientId);
  const lid = hex(id);
  if (!pid || !lid) return null;
  const mine = and(eq(healthSummaryShareLinks.id, lid), eq(healthSummaryShareLinks.patientId, pid));
  const [updated] = await db
    .update(healthSummaryShareLinks)
    .set({ revokedAt: now, updatedAt: sql`now()` })
    .where(and(mine, isNull(healthSummaryShareLinks.revokedAt)))
    .returning();
  if (updated) return { link: shareLinkDoc(updated), changed: true };
  const [existing] = await db.select().from(healthSummaryShareLinks).where(mine).limit(1);
  return existing ? { link: shareLinkDoc(existing), changed: false } : null;
}

export async function shareLinkByTokenHash(tokenHash: string, db: DbOrTx = getDb()): Promise<ShareLinkDoc | null> {
  const [row] = await db.select().from(healthSummaryShareLinks).where(eq(healthSummaryShareLinks.tokenHash, tokenHash)).limit(1);
  return row ? shareLinkDoc(row) : null;
}

/** Count one open. */
export async function noteShareLinkOpened(id: string, now: Date, db: DbOrTx = getDb()): Promise<void> {
  const lid = hex(id);
  if (!lid) return;
  await db
    .update(healthSummaryShareLinks)
    .set({ accessCount: sql`${healthSummaryShareLinks.accessCount} + 1`, lastAccessedAt: now, updatedAt: sql`now()` })
    .where(eq(healthSummaryShareLinks.id, lid));
}

/** Revoke the live links made for this record or by it for a family member. */
export async function revokeShareLinksOfPatient(patientId: string, now: Date, db: DbOrTx = getDb()): Promise<void> {
  const pid = hex(patientId);
  if (!pid) return;
  await db
    .update(healthSummaryShareLinks)
    .set({ revokedAt: now, updatedAt: sql`now()` })
    .where(
      and(
        or(eq(healthSummaryShareLinks.patientId, pid), eq(healthSummaryShareLinks.sharedById, pid)),
        isNull(healthSummaryShareLinks.revokedAt),
        gt(healthSummaryShareLinks.expiresAt, now)
      )
    );
}
