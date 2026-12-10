import 'server-only';

import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { patientInTenant } from '@/lib/db/scope';
import { emcrAccessRequests, emcrInviteDependents, emcrInvites, patients } from '@/lib/db/schema';

/**
 * eMCR invites and access requests (Postgres): clinic-issued app invites (`emcr_invites`, with
 * their extra records in `emcr_invite_dependents`), the requests clinics answer
 * (`emcr_access_requests`), and the patient lookups that only these flows make. Storage for
 * lib/emcr/invite.ts, lib/emcr/claim.ts, emcr/access-requests and emcr-requests/*.
 */

export type EmcrInviteMode = 'self' | 'guardian';
export type EmcrInviteChannel = 'print' | 'sms' | 'both';

export type InviteLean = {
  _id: string;
  tenantId: string;
  mode: EmcrInviteMode;
  patientId: string;
  dependentIds: string[];
  relationship?: string;
  phone: string;
  expiresAt: Date;
  usedAt?: Date;
  revokedAt?: Date;
};

const ids = (values: unknown[]) => [...new Set(values.map(String))].filter(isHexId);

// ── Invites ──────────────────────────────────────────────────────────────────

const dependentIdsSql = sql<string[]>`coalesce((select array_agg(d.patient_id order by d.patient_id)
  from ${emcrInviteDependents} d where d.invite_id = ${sql.raw('"emcr_invites"."id"')}), '{}')`;

export async function findInviteByHash(codeHash: string, db: DbOrTx = getDb()): Promise<InviteLean | null> {
  const [row] = await db
    .select({
      id: emcrInvites.id,
      tenantId: emcrInvites.tenantId,
      mode: emcrInvites.mode,
      patientId: emcrInvites.patientId,
      dependentIds: dependentIdsSql,
      relationship: emcrInvites.relationship,
      phone: emcrInvites.phone,
      expiresAt: emcrInvites.expiresAt,
      usedAt: emcrInvites.usedAt,
      revokedAt: emcrInvites.revokedAt,
    })
    .from(emcrInvites)
    .where(eq(emcrInvites.codeHash, codeHash));
  if (!row) return null;
  const invite: InviteLean = {
    _id: row.id,
    tenantId: row.tenantId,
    mode: row.mode,
    patientId: row.patientId,
    dependentIds: row.dependentIds,
    phone: row.phone,
    expiresAt: row.expiresAt,
  };
  if (row.relationship != null) invite.relationship = row.relationship;
  if (row.usedAt != null) invite.usedAt = row.usedAt;
  if (row.revokedAt != null) invite.revokedAt = row.revokedAt;
  return invite;
}

const unspent = and(isNull(emcrInvites.usedAt), isNull(emcrInvites.revokedAt));

/** Cancel the clinic's unused invites for the patient. Returns how many. */
export async function revokeOpenInvites(tenantId: string, patientId: string, now = new Date(), db: DbOrTx = getDb()): Promise<number> {
  if (!isHexId(tenantId) || !isHexId(patientId)) return 0;
  const rows = await db
    .update(emcrInvites)
    .set({ revokedAt: now, updatedAt: now })
    .where(and(eq(emcrInvites.tenantId, tenantId), eq(emcrInvites.patientId, patientId), unspent))
    .returning({ id: emcrInvites.id });
  return rows.length;
}

/** A new invite with its extra records, in one transaction. Throws a unique violation on a taken code hash. */
export async function insertInvite(
  invite: {
    codeHash: string;
    tenantId: string;
    mode: EmcrInviteMode;
    patientId: string;
    dependentIds: string[];
    relationship?: string;
    phone: string;
    channel: EmcrInviteChannel;
    issuedById?: string;
    expiresAt: Date;
  },
  db: DbOrTx = getDb()
): Promise<string> {
  return db.transaction(async (tx) => {
    const { dependentIds, ...values } = invite;
    const [row] = await tx
      .insert(emcrInvites)
      .values({ ...values, relationship: values.relationship ?? null, issuedById: values.issuedById ?? null })
      .returning({ id: emcrInvites.id });
    const extra = ids(dependentIds);
    if (extra.length) await tx.insert(emcrInviteDependents).values(extra.map((patientId) => ({ inviteId: row.id, patientId })));
    return row.id;
  });
}

/** Mark the invite used by the account, only while unused, unrevoked and unexpired. */
export async function spendInvite(id: string, accountId: string, now = new Date(), db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(emcrInvites)
    .set({ usedAt: now, usedByAccountId: accountId, updatedAt: now })
    .where(and(eq(emcrInvites.id, id), unspent, gt(emcrInvites.expiresAt, now)))
    .returning({ id: emcrInvites.id });
  return rows.length === 1;
}

/** The clinic's open (usable) invite for the patient, if any. */
export async function openInviteFor(tenantId: string, patientId: string, now = new Date(), db: DbOrTx = getDb()) {
  const [row] = await db
    .select({ mode: emcrInvites.mode, channel: emcrInvites.channel, phone: emcrInvites.phone, expiresAt: emcrInvites.expiresAt })
    .from(emcrInvites)
    .where(and(eq(emcrInvites.tenantId, tenantId), eq(emcrInvites.patientId, patientId), unspent, gt(emcrInvites.expiresAt, now)))
    .orderBy(desc(emcrInvites.createdAt))
    .limit(1);
  return row ?? null;
}

// ── Patient lookups for these flows ──────────────────────────────────────────

export type PatientContact = {
  _id: string;
  firstName: string;
  lastName: string;
  patientCode: string | null;
  dateOfBirth: Date;
  phone: string;
  email: string | null;
  active: boolean;
};

const contactColumns = {
  _id: patients.id,
  firstName: patients.firstName,
  lastName: patients.lastName,
  patientCode: patients.patientCode,
  dateOfBirth: patients.dateOfBirth,
  phone: patients.phone,
  email: patients.email,
  active: patients.active,
};

/** Records among `recordIds`, optionally only those at `tenantId` and only active ones. */
export async function patientContacts(
  recordIds: unknown[],
  options: { tenantId?: string; activeOnly?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<PatientContact[]> {
  const wanted = ids(recordIds);
  if (!wanted.length) return [];
  return db
    .select(contactColumns)
    .from(patients)
    .where(
      and(
        inArray(patients.id, wanted),
        options.activeOnly ? eq(patients.active, true) : undefined,
        options.tenantId ? patientInTenant(options.tenantId) : undefined
      )
    )
    .orderBy(asc(patients.id));
}

/** Other active records at the clinic with one of these phone numbers (likely siblings). */
export async function clinicRecordsOnPhone(
  tenantId: string,
  variants: string[],
  excludeId: string,
  limit: number,
  db: DbOrTx = getDb()
): Promise<PatientContact[]> {
  if (!variants.length) return [];
  return db
    .select(contactColumns)
    .from(patients)
    .where(and(inArray(patients.phone, variants), ne(patients.id, excludeId), eq(patients.active, true), patientInTenant(tenantId)))
    .orderBy(asc(patients.id))
    .limit(limit);
}

/** Active records at the clinic born in [from, to): the "request access" candidates. */
export async function clinicPatientsBornBetween(tenantId: string, from: Date, to: Date, limit: number, db: DbOrTx = getDb()) {
  return db
    .select(contactColumns)
    .from(patients)
    .where(and(eq(patients.active, true), gte(patients.dateOfBirth, from), lt(patients.dateOfBirth, to), patientInTenant(tenantId)))
    .orderBy(asc(patients.id))
    .limit(limit);
}

/**
 * Take the patient's daily slot for sign-in instructions: false when some were sent within
 * `intervalMs`. `releaseEmcrInstructionsSlot` gives it back when nothing went out.
 */
export async function claimEmcrInstructionsSlot(patientId: string, intervalMs: number, now = new Date(), db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(patients)
    .set({ emcrInstructionsSentAt: now })
    .where(
      and(
        eq(patients.id, patientId),
        or(isNull(patients.emcrInstructionsSentAt), lt(patients.emcrInstructionsSentAt, new Date(now.getTime() - intervalMs)))
      )
    )
    .returning({ id: patients.id });
  return rows.length > 0;
}

export async function releaseEmcrInstructionsSlot(patientId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(patients).set({ emcrInstructionsSentAt: null }).where(eq(patients.id, patientId));
}

// ── Access requests ──────────────────────────────────────────────────────────

export type EmcrAccessRequest = typeof emcrAccessRequests.$inferSelect;
export type EmcrRequestStatus = EmcrAccessRequest['status'];

/** Serializes the upserts of one logical request (no unique index can express "one pending"). */
async function lockRequestKey(tx: DbOrTx, key: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`emcr-request:${key}`}, 0))`);
}

/**
 * The pending "access" request for this person at the clinic, made once: a repeat keeps the
 * first contact details and only fills in the matched record.
 */
export async function upsertAccessRequest(
  input: {
    tenantId: string;
    firstName: string;
    lastName: string;
    dateOfBirth: Date;
    contactPhone?: string | null;
    contactEmail?: string | null;
    termsAcceptedAt?: Date | null;
    patientId?: string | null;
  },
  db: DbOrTx = getDb()
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockRequestKey(tx, ['access', input.tenantId, input.firstName, input.lastName, input.dateOfBirth.toISOString()].join('|'));
    const [existing] = await tx
      .select({ id: emcrAccessRequests.id })
      .from(emcrAccessRequests)
      .where(
        and(
          eq(emcrAccessRequests.kind, 'access'),
          eq(emcrAccessRequests.tenantId, input.tenantId),
          eq(emcrAccessRequests.status, 'pending'),
          eq(emcrAccessRequests.firstName, input.firstName),
          eq(emcrAccessRequests.lastName, input.lastName),
          eq(emcrAccessRequests.dateOfBirth, input.dateOfBirth)
        )
      )
      .limit(1);
    if (existing) {
      if (input.patientId) {
        await tx.update(emcrAccessRequests).set({ patientId: input.patientId, updatedAt: new Date() }).where(eq(emcrAccessRequests.id, existing.id));
      }
      return;
    }
    await tx.insert(emcrAccessRequests).values({
      kind: 'access',
      tenantId: input.tenantId,
      status: 'pending',
      firstName: input.firstName,
      lastName: input.lastName,
      dateOfBirth: input.dateOfBirth,
      contactPhone: input.contactPhone ?? null,
      contactEmail: input.contactEmail ?? null,
      termsAcceptedAt: input.termsAcceptedAt ?? null,
      patientId: input.patientId ?? null,
    });
  });
}

/** The pending "adult_profile" request for this account and record at the clinic; a repeat updates the relationship. */
export async function upsertAdultProfileRequest(
  input: { tenantId: string; accountId: string; patientId: string; relationship: string; firstName: string; dateOfBirth: Date; contactPhone?: string | null },
  db: DbOrTx = getDb()
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockRequestKey(tx, ['adult_profile', input.tenantId, input.accountId, input.patientId].join('|'));
    const [existing] = await tx
      .select({ id: emcrAccessRequests.id })
      .from(emcrAccessRequests)
      .where(
        and(
          eq(emcrAccessRequests.kind, 'adult_profile'),
          eq(emcrAccessRequests.tenantId, input.tenantId),
          eq(emcrAccessRequests.accountId, input.accountId),
          eq(emcrAccessRequests.patientId, input.patientId),
          eq(emcrAccessRequests.status, 'pending')
        )
      )
      .limit(1);
    if (existing) {
      await tx.update(emcrAccessRequests).set({ relationship: input.relationship, updatedAt: new Date() }).where(eq(emcrAccessRequests.id, existing.id));
      return;
    }
    await tx.insert(emcrAccessRequests).values({
      kind: 'adult_profile',
      tenantId: input.tenantId,
      accountId: input.accountId,
      patientId: input.patientId,
      status: 'pending',
      relationship: input.relationship,
      firstName: input.firstName,
      dateOfBirth: input.dateOfBirth,
      contactPhone: input.contactPhone ?? null,
    });
  });
}

/** The clinic's requests with this status: pending oldest first, decided newest first. */
export async function listEmcrRequests(tenantId: string, status: EmcrRequestStatus, limit: number, db: DbOrTx = getDb()) {
  return db
    .select()
    .from(emcrAccessRequests)
    .where(and(eq(emcrAccessRequests.tenantId, tenantId), eq(emcrAccessRequests.status, status)))
    .orderBy(status === 'pending' ? asc(emcrAccessRequests.createdAt) : desc(emcrAccessRequests.createdAt), asc(emcrAccessRequests.id))
    .limit(limit);
}

export async function countPendingEmcrRequests(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(emcrAccessRequests)
    .where(and(eq(emcrAccessRequests.tenantId, tenantId), eq(emcrAccessRequests.status, 'pending')));
  return row?.n ?? 0;
}

export async function getEmcrRequest(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<EmcrAccessRequest | null> {
  if (!isHexId(id)) return null;
  const [row] = await db
    .select()
    .from(emcrAccessRequests)
    .where(and(eq(emcrAccessRequests.id, id.toLowerCase()), eq(emcrAccessRequests.tenantId, tenantId)));
  return row ?? null;
}

export type EmcrDecision = { decidedById: string | null; decidedAt: Date; note?: string };

const decisionValues = (d: EmcrDecision) => ({
  decidedById: d.decidedById && isHexId(d.decidedById) ? d.decidedById : null,
  decidedAt: d.decidedAt,
  ...(d.note ? { note: d.note } : {}),
  updatedAt: d.decidedAt,
});

/** Decide one pending request. False when it was no longer pending. */
export async function decideEmcrRequest(
  id: string,
  status: 'approved' | 'rejected',
  decision: EmcrDecision,
  patientId?: string,
  db: DbOrTx = getDb()
): Promise<boolean> {
  const rows = await db
    .update(emcrAccessRequests)
    .set({ status, ...decisionValues(decision), ...(patientId ? { patientId } : {}) })
    .where(and(eq(emcrAccessRequests.id, id), eq(emcrAccessRequests.status, 'pending')))
    .returning({ id: emcrAccessRequests.id });
  return rows.length > 0;
}

/**
 * Approve this account's pending adult_profile requests at the clinic that are about the same
 * person: the request itself, any for the chosen record, and any with the same name and birth date.
 */
export async function approveAdultProfileRequests(
  input: { requestId: string; accountId: string; tenantId: string; patientId: string; firstName: string; dateOfBirth: Date | null },
  decision: EmcrDecision,
  db: DbOrTx = getDb()
): Promise<number> {
  const samePerson = or(
    eq(emcrAccessRequests.id, input.requestId),
    eq(emcrAccessRequests.patientId, input.patientId),
    and(
      eq(emcrAccessRequests.firstName, input.firstName),
      input.dateOfBirth ? eq(emcrAccessRequests.dateOfBirth, input.dateOfBirth) : isNull(emcrAccessRequests.dateOfBirth)
    )
  );
  const rows = await db
    .update(emcrAccessRequests)
    .set({ status: 'approved', ...decisionValues(decision) })
    .where(
      and(
        eq(emcrAccessRequests.kind, 'adult_profile'),
        eq(emcrAccessRequests.accountId, input.accountId),
        eq(emcrAccessRequests.tenantId, input.tenantId),
        eq(emcrAccessRequests.status, 'pending'),
        samePerson
      )
    )
    .returning({ id: emcrAccessRequests.id });
  return rows.length;
}
