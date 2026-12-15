import 'server-only';

import { and, count, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { nextSequence } from '@/lib/db/counters';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { documentSeals, patients, users } from '@/lib/db/schema';

/**
 * Document seals (Postgres): storage for lib/document-seal.ts, which signs and checks them.
 * `tenantId` null is a seal issued without a clinic (legacy records without one).
 */

export type SealRow = typeof documentSeals.$inferSelect;
export type SealType = SealRow['documentType'];
export type SealCopy = SealRow['copyType'];

const lower = (id: string) => id.toLowerCase();
const tenantIs = (tenantId: string | null) => (tenantId ? eq(documentSeals.tenantId, tenantId) : isNull(documentSeals.tenantId));

/** The newest unrevoked seal of this copy for the same content (repeat downloads reuse it). */
export async function findReusableSeal(
  q: { tenantId: string | null; documentType: SealType; documentId: string; copyType: SealCopy; contentHash: string },
  db: DbOrTx = getDb()
): Promise<SealRow | null> {
  const [row] = await db
    .select()
    .from(documentSeals)
    .where(
      and(
        tenantIs(q.tenantId),
        eq(documentSeals.documentType, q.documentType),
        eq(documentSeals.documentId, lower(q.documentId)),
        eq(documentSeals.copyType, q.copyType),
        eq(documentSeals.contentHash, q.contentHash),
        isNull(documentSeals.revokedAt)
      )
    )
    .orderBy(desc(documentSeals.printNumber))
    .limit(1);
  return row ?? null;
}

/** How many copies of a document were sealed. */
export async function countSeals(tenantId: string | null, documentType: SealType, documentId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(documentSeals)
    .where(and(tenantIs(tenantId), eq(documentSeals.documentType, documentType), eq(documentSeals.documentId, lower(documentId))));
  return row?.n ?? 0;
}

/** The next copy number of a document (counter `seal:<type>:<id>`, seeded from the seals already issued). */
export function nextPrintNumber(tenantId: string | null, documentType: SealType, documentId: string, db: DbOrTx = getDb()): Promise<number> {
  return nextSequence(tenantId, `seal:${documentType}:${lower(documentId)}`, () => countSeals(tenantId, documentType, documentId, db), db);
}

export type NewSeal = Omit<typeof documentSeals.$inferInsert, 'id' | 'createdAt' | 'updatedAt'>;

/** Stores a seal; false when the serial is taken (the caller draws another). */
export async function insertSeal(seal: NewSeal, db: DbOrTx = getDb()): Promise<boolean> {
  try {
    await db.insert(documentSeals).values({ id: newId(), ...seal, documentId: lower(seal.documentId) });
    return true;
  } catch (error) {
    const e = pgError(error);
    if (e?.code === UNIQUE_VIOLATION && e.constraint === 'document_seals_serial_uq') return false;
    throw error;
  }
}

export async function getSealBySerial(serial: string, db: DbOrTx = getDb()): Promise<SealRow | null> {
  const [row] = await db.select().from(documentSeals).where(eq(documentSeals.serial, serial));
  return row ?? null;
}

/** Counts a check of the seal on the public verify page. */
export async function noteSealVerified(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(documentSeals)
    .set({ verificationCount: sql`${documentSeals.verificationCount} + 1`, lastVerifiedAt: new Date(), updatedAt: new Date() })
    .where(eq(documentSeals.id, id));
}

/** Revokes one unrevoked seal of the clinic (or of no clinic). */
export async function revokeSealBySerial(
  serial: string,
  tenantId: string | null,
  by: { userId?: string; reason?: string },
  db: DbOrTx = getDb()
): Promise<boolean> {
  const rows = await db
    .update(documentSeals)
    .set({
      revokedAt: new Date(),
      revokedById: by.userId && isHexId(lower(by.userId)) ? lower(by.userId) : null,
      revokedReason: by.reason?.slice(0, 300) || null,
      updatedAt: new Date(),
    })
    .where(and(eq(documentSeals.serial, serial), tenantIs(tenantId), isNull(documentSeals.revokedAt)))
    .returning({ id: documentSeals.id });
  return rows.length === 1;
}

/** Revokes the patient copies of a document issued since `since` (a withdrawn certificate release). */
export async function revokeSealsSince(
  q: { tenantId: string; documentType: SealType; documentId: string; copyType: SealCopy; since: Date },
  by: { userId?: string; reason?: string },
  db: DbOrTx = getDb()
): Promise<number> {
  const rows = await db
    .update(documentSeals)
    .set({
      revokedAt: new Date(),
      revokedById: by.userId && isHexId(lower(by.userId)) ? lower(by.userId) : null,
      revokedReason: by.reason?.slice(0, 300) || null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentSeals.tenantId, q.tenantId),
        eq(documentSeals.documentType, q.documentType),
        eq(documentSeals.documentId, lower(q.documentId)),
        eq(documentSeals.copyType, q.copyType),
        gte(documentSeals.issuedAt, q.since),
        isNull(documentSeals.revokedAt)
      )
    )
    .returning({ id: documentSeals.id });
  return rows.length;
}

// ── Sealed documents ─────────────────────────────────────────────────────────────────────

/**
 * The names a seal shows (patient first and last name, a staff member's name), by id, whatever
 * clinic they belong to now: Mongoose's populate behind the seals didn't scope them either, and
 * the content hash only reads the ids.
 */
export async function sealNames(
  patientIds: string[],
  userIds: string[],
  db: DbOrTx = getDb()
): Promise<{ patients: Map<string, { _id: string; firstName: string; lastName: string }>; users: Map<string, { _id: string; name: string }> }> {
  const pIds = [...new Set(patientIds.filter(Boolean).map(lower))];
  const uIds = [...new Set(userIds.filter(Boolean).map(lower))];
  const [pts, us] = await Promise.all([
    pIds.length
      ? db.select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName }).from(patients).where(inArray(patients.id, pIds))
      : Promise.resolve([]),
    uIds.length ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, uIds)) : Promise.resolve([]),
  ]);
  return {
    patients: new Map(pts.map((p) => [p.id, { _id: p.id, firstName: p.firstName, lastName: p.lastName }])),
    users: new Map(us.map((u) => [u.id, { _id: u.id, name: u.name }])),
  };
}
