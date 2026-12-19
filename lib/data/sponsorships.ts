import 'server-only';

import { and, asc, desc, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { clinicSponsorshipPayments, clinicSponsorships, medicalRepresentatives, repTenants, tenants } from '@/lib/db/schema';
import type { PlatformInvoiceBuyer } from '@/lib/domain/PlatformInvoice';

/**
 * Medical reps paying for a clinic's subscription (Postgres `clinic_sponsorships` and its
 * `clinic_sponsorship_payments`). Replaces models/ClinicSponsorship. The rep and clinic reads it
 * needs (names, links, activation) come from `medical_representatives`, `rep_tenants` and
 * `tenants`.
 */

export const OPEN_SPONSORSHIP_STATUSES = ['pending', 'accepted'] as const;
export type SponsorshipStatus = (typeof clinicSponsorships.$inferSelect)['status'];
export type Side = 'clinic' | 'rep';
export type SponsorshipActor = { side: 'clinic'; tenantId: string; userId: string } | { side: 'rep'; userId: string };

export type SponsorshipPaymentDoc = { orderId: string; paymentId: string; months: number; amount: number; paidAt: Date; refundedAt?: Date };
export type SponsorshipDoc = {
  _id: string;
  tenantId: string;
  repId: string;
  repUserId: string;
  initiatedBy: Side;
  initiatedByUserId: string;
  message?: string;
  status: SponsorshipStatus;
  respondedAt?: Date;
  respondedBy?: string;
  endedAt?: Date;
  endedBy?: Side;
  paidThrough?: Date;
  reminderSentFor?: Date;
  payments: SponsorshipPaymentDoc[];
  createdAt: Date;
  updatedAt: Date;
};

const lower = (id: string) => id.toLowerCase();
const hex = (id: unknown) => (typeof id === 'string' && isHexId(lower(id)) ? lower(id) : null);

type Row = typeof clinicSponsorships.$inferSelect;

function sponsorshipDoc(row: Row, payments: (typeof clinicSponsorshipPayments.$inferSelect)[]): SponsorshipDoc {
  return {
    _id: row.id,
    tenantId: row.tenantId,
    repId: row.repId,
    repUserId: row.repUserId,
    initiatedBy: row.initiatedBy,
    initiatedByUserId: row.initiatedByUserId,
    ...(row.message != null ? { message: row.message } : {}),
    status: row.status,
    ...(row.respondedAt ? { respondedAt: row.respondedAt } : {}),
    ...(row.respondedById ? { respondedBy: row.respondedById } : {}),
    ...(row.endedAt ? { endedAt: row.endedAt } : {}),
    ...(row.endedBy ? { endedBy: row.endedBy } : {}),
    ...(row.paidThrough ? { paidThrough: row.paidThrough } : {}),
    ...(row.reminderSentFor ? { reminderSentFor: row.reminderSentFor } : {}),
    payments: payments.map((p) => ({
      orderId: p.orderId,
      paymentId: p.paymentId,
      months: p.months,
      amount: p.amount,
      paidAt: p.paidAt,
      ...(p.refundedAt ? { refundedAt: p.refundedAt } : {}),
    })),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function withPayments(rows: Row[], db: DbOrTx): Promise<SponsorshipDoc[]> {
  if (!rows.length) return [];
  const payments = await db
    .select()
    .from(clinicSponsorshipPayments)
    .where(inArray(clinicSponsorshipPayments.sponsorshipId, rows.map((r) => r.id)))
    .orderBy(asc(clinicSponsorshipPayments.position));
  const by = new Map<string, (typeof payments)[number][]>();
  for (const p of payments) by.set(p.sponsorshipId, [...(by.get(p.sponsorshipId) ?? []), p]);
  return rows.map((r) => sponsorshipDoc(r, by.get(r.id) ?? []));
}

const ownWhere = (id: string, actor: SponsorshipActor) =>
  actor.side === 'clinic'
    ? and(eq(clinicSponsorships.id, id), eq(clinicSponsorships.tenantId, lower(actor.tenantId)))
    : and(eq(clinicSponsorships.id, id), eq(clinicSponsorships.repUserId, lower(actor.userId)));

/** The rep's sponsorships, newest first. */
export async function sponsorshipsOfRepUser(repUserId: string, limit = 100, db: DbOrTx = getDb()): Promise<SponsorshipDoc[]> {
  const uid = hex(repUserId);
  if (!uid) return [];
  const rows = await db
    .select()
    .from(clinicSponsorships)
    .where(eq(clinicSponsorships.repUserId, uid))
    .orderBy(desc(clinicSponsorships.createdAt), desc(clinicSponsorships.id))
    .limit(limit);
  return withPayments(rows, db);
}

/** The clinic's sponsorships, newest first. */
export async function sponsorshipsOfTenant(tenantId: string, limit = 20, db: DbOrTx = getDb()): Promise<SponsorshipDoc[]> {
  const tid = hex(tenantId);
  if (!tid) return [];
  const rows = await db
    .select()
    .from(clinicSponsorships)
    .where(eq(clinicSponsorships.tenantId, tid))
    .orderBy(desc(clinicSponsorships.createdAt), desc(clinicSponsorships.id))
    .limit(limit);
  return withPayments(rows, db);
}

export async function getSponsorship(id: string, db: DbOrTx = getDb()): Promise<SponsorshipDoc | null> {
  const sid = hex(id);
  if (!sid) return null;
  const [row] = await db.select().from(clinicSponsorships).where(eq(clinicSponsorships.id, sid)).limit(1);
  return row ? (await withPayments([row], db))[0] : null;
}

/** The sponsorship when it is the actor's (their clinic's, or theirs as the rep). */
export async function ownSponsorship(id: string, actor: SponsorshipActor, db: DbOrTx = getDb()): Promise<SponsorshipDoc | null> {
  const sid = hex(id);
  if (!sid) return null;
  const [row] = await db.select().from(clinicSponsorships).where(ownWhere(sid, actor)).limit(1);
  return row ? (await withPayments([row], db))[0] : null;
}

/** The rep's own sponsorship by id (the checkout). */
export async function repUserSponsorship(id: string, repUserId: string, db: DbOrTx = getDb()) {
  const uid = hex(repUserId);
  if (!uid) return null;
  return ownSponsorship(id, { side: 'rep', userId: uid }, db);
}

export class SponsorshipOpenError extends Error {
  constructor() {
    super('This clinic already has a sponsorship open');
    this.name = 'SponsorshipOpenError';
  }
}

/** A new pending sponsorship. Throws SponsorshipOpenError when the clinic already has an open one. */
export async function createSponsorship(
  input: { tenantId: string; repId: string; repUserId: string; initiatedBy: Side; initiatedByUserId: string; message?: string },
  db: DbOrTx = getDb()
): Promise<SponsorshipDoc> {
  try {
    const [row] = await db
      .insert(clinicSponsorships)
      .values({
        id: newId(),
        tenantId: lower(input.tenantId),
        repId: lower(input.repId),
        repUserId: lower(input.repUserId),
        initiatedBy: input.initiatedBy,
        initiatedByUserId: lower(input.initiatedByUserId),
        message: input.message ?? null,
        status: 'pending',
      })
      .returning();
    return sponsorshipDoc(row, []);
  } catch (error) {
    const pg = pgError(error);
    if (pg?.code === UNIQUE_VIOLATION && pg.constraint === 'clinic_sponsorships_one_open_per_clinic_uq') throw new SponsorshipOpenError();
    throw error;
  }
}

/** Accept or decline: only a pending one the other side started. Null when nothing matched. */
export async function answerSponsorship(
  id: string,
  actor: SponsorshipActor,
  status: 'accepted' | 'declined',
  db: DbOrTx = getDb()
): Promise<SponsorshipDoc | null> {
  const sid = hex(id);
  if (!sid) return null;
  const now = new Date();
  const [row] = await db
    .update(clinicSponsorships)
    .set({ status, respondedAt: now, respondedById: lower(actor.userId), updatedAt: now })
    .where(and(ownWhere(sid, actor), eq(clinicSponsorships.status, 'pending'), ne(clinicSponsorships.initiatedBy, actor.side)))
    .returning();
  return row ? (await withPayments([row], db))[0] : null;
}

/**
 * Close an open sponsorship that is still in `from`: a pending one is cancelled, an accepted
 * one ended. An ended one no longer names its rep as the plan's sponsor (paid time stays).
 * Null when it changed meanwhile.
 */
export async function closeSponsorship(id: string, actor: SponsorshipActor, from: 'pending' | 'accepted'): Promise<SponsorshipDoc | null> {
  const sid = hex(id);
  if (!sid) return null;
  const next = from === 'pending' ? 'cancelled' : 'ended';
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx
      .update(clinicSponsorships)
      .set({ status: next, endedAt: now, endedBy: actor.side, updatedAt: now })
      .where(and(ownWhere(sid, actor), eq(clinicSponsorships.status, from)))
      .returning();
    if (!row) return null;
    if (next === 'ended') {
      await tx
        .update(tenants)
        .set({ sponsorSponsorshipId: null, sponsorRepId: null, sponsorRepName: null, sponsorCompany: null, updatedAt: now })
        .where(and(eq(tenants.id, row.tenantId), eq(tenants.sponsorSponsorshipId, row.id)));
    }
    return (await withPayments([row], tx))[0];
  });
}

/**
 * Record a paid sponsorship order once, and move its paid-through date. True when this call
 * recorded it.
 */
export async function addSponsorshipPayment(
  sponsorshipId: string,
  payment: { orderId: string; paymentId: string; months: number; amount: number },
  paidThrough: Date | undefined
): Promise<boolean> {
  const sid = hex(sponsorshipId);
  if (!sid) return false;
  return getDb().transaction(async (tx) => {
    const [row] = await tx.select({ id: clinicSponsorships.id }).from(clinicSponsorships).where(eq(clinicSponsorships.id, sid)).for('update');
    if (!row) return false;
    const existing = await tx
      .select({ orderId: clinicSponsorshipPayments.orderId })
      .from(clinicSponsorshipPayments)
      .where(eq(clinicSponsorshipPayments.sponsorshipId, sid));
    if (existing.some((p) => p.orderId === payment.orderId)) return false;
    const now = new Date();
    await tx.insert(clinicSponsorshipPayments).values({
      id: newId(),
      sponsorshipId: sid,
      position: existing.length,
      orderId: payment.orderId,
      paymentId: payment.paymentId,
      months: payment.months,
      amount: payment.amount,
      paidAt: now,
    });
    await tx
      .update(clinicSponsorships)
      .set({ ...(paidThrough ? { paidThrough } : {}), updatedAt: now })
      .where(eq(clinicSponsorships.id, sid));
    return true;
  });
}

/** Accepted sponsorships whose paid time ends in (now, until] and whose rep wasn't reminded for that end yet. */
export async function sponsorshipsDueReminder(now: Date, until: Date, limit = 500, db: DbOrTx = getDb()): Promise<SponsorshipDoc[]> {
  const rows = await db
    .select()
    .from(clinicSponsorships)
    .where(
      and(
        eq(clinicSponsorships.status, 'accepted'),
        gt(clinicSponsorships.paidThrough, now),
        lte(clinicSponsorships.paidThrough, until),
        sql`${clinicSponsorships.reminderSentFor} is distinct from ${clinicSponsorships.paidThrough}`
      )
    )
    .orderBy(asc(clinicSponsorships.paidThrough))
    .limit(limit);
  return withPayments(rows, db);
}

/** Claim the renewal reminder for this paid-through date. False when it was claimed already or the date moved. */
export async function claimRenewalReminder(id: string, paidThrough: Date, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .update(clinicSponsorships)
    .set({ reminderSentFor: paidThrough })
    .where(
      and(
        eq(clinicSponsorships.id, lower(id)),
        eq(clinicSponsorships.paidThrough, paidThrough),
        or(isNull(clinicSponsorships.reminderSentFor), ne(clinicSponsorships.reminderSentFor, paidThrough))
      )
    )
    .returning({ id: clinicSponsorships.id });
  return rows.length > 0;
}

// ── Reps and clinics ────────────────────────────────────────────────────────

export type RepBrief = {
  _id: string;
  userId: string | null;
  firstName: string;
  lastName: string;
  company: string;
  email: string;
  isActivated: boolean;
  status: 'active' | 'inactive' | 'on-leave';
  notificationsEnabled: boolean | null;
};

const repColumns = {
  _id: medicalRepresentatives.id,
  userId: medicalRepresentatives.userId,
  firstName: medicalRepresentatives.firstName,
  lastName: medicalRepresentatives.lastName,
  company: medicalRepresentatives.company,
  email: medicalRepresentatives.email,
  isActivated: medicalRepresentatives.isActivated,
  status: medicalRepresentatives.status,
  notificationsEnabled: medicalRepresentatives.notificationsEnabled,
};

export async function getRepBrief(repId: string, db: DbOrTx = getDb()): Promise<RepBrief | null> {
  const id = hex(repId);
  if (!id) return null;
  const [row] = await db.select(repColumns).from(medicalRepresentatives).where(eq(medicalRepresentatives.id, id)).limit(1);
  return row ?? null;
}

export async function repBriefs(repIds: string[], db: DbOrTx = getDb()): Promise<Map<string, RepBrief>> {
  const ids = [...new Set(repIds.map(lower))].filter((id) => isHexId(id));
  if (!ids.length) return new Map();
  const rows = await db.select(repColumns).from(medicalRepresentatives).where(inArray(medicalRepresentatives.id, ids));
  return new Map(rows.map((r) => [r._id, r]));
}

/** Whether the rep works with the clinic (rep_tenants). */
export async function repLinkedToTenant(repId: string, tenantId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db
    .select({ repId: repTenants.repId })
    .from(repTenants)
    .where(and(eq(repTenants.repId, lower(repId)), eq(repTenants.tenantId, lower(tenantId))))
    .limit(1);
  return !!row;
}

/** Active clinics the rep (by login) is linked to that have no open sponsorship, by name. */
export async function sponsorableTenantsOfRepUser(repUserId: string, db: DbOrTx = getDb()): Promise<{ id: string; name: string }[]> {
  const uid = hex(repUserId);
  if (!uid) return [];
  const rows = await db
    .select({ id: tenants.id, name: tenants.name, displayName: tenants.displayName })
    .from(tenants)
    .innerJoin(repTenants, eq(repTenants.tenantId, tenants.id))
    .innerJoin(medicalRepresentatives, eq(medicalRepresentatives.id, repTenants.repId))
    .where(
      and(
        eq(medicalRepresentatives.userId, uid),
        eq(tenants.status, 'active'),
        sql`not exists (select 1 from ${clinicSponsorships} cs where cs.tenant_id = ${tenants.id} and cs.status in ('pending', 'accepted'))`
      )
    )
    .orderBy(asc(tenants.name), asc(tenants.id))
    .limit(200);
  return rows.map((t) => ({ id: t.id, name: t.displayName || t.name || 'Clinic' }));
}

/** Activated, active reps linked to the clinic, by last then first name. */
export async function linkedActiveReps(tenantId: string, db: DbOrTx = getDb()) {
  const tid = hex(tenantId);
  if (!tid) return [];
  return db
    .select({ id: medicalRepresentatives.id, firstName: medicalRepresentatives.firstName, lastName: medicalRepresentatives.lastName, company: medicalRepresentatives.company })
    .from(medicalRepresentatives)
    .innerJoin(repTenants, eq(repTenants.repId, medicalRepresentatives.id))
    .where(and(eq(repTenants.tenantId, tid), eq(medicalRepresentatives.isActivated, true), eq(medicalRepresentatives.status, 'active')))
    .orderBy(asc(medicalRepresentatives.lastName), asc(medicalRepresentatives.firstName), asc(medicalRepresentatives.id))
    .limit(200);
}

/** Clinic names (display name, else name) by id. */
export async function clinicNames(ids: string[], db: DbOrTx = getDb()): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.map(lower))].filter((id) => isHexId(id));
  if (!wanted.length) return new Map();
  const rows = await db.select({ id: tenants.id, name: tenants.name, displayName: tenants.displayName }).from(tenants).where(inArray(tenants.id, wanted));
  return new Map(rows.map((t) => [t.id, t.displayName || t.name || 'Clinic']));
}

/** The active clinic's name, or null. */
export async function activeClinicNamed(tenantId: string, db: DbOrTx = getDb()): Promise<string | null> {
  const tid = hex(tenantId);
  if (!tid) return null;
  const [row] = await db
    .select({ name: tenants.name, displayName: tenants.displayName })
    .from(tenants)
    .where(and(eq(tenants.id, tid), eq(tenants.status, 'active')))
    .limit(1);
  return row ? row.displayName || row.name || 'Clinic' : null;
}

/** A rep who sponsored a clinic is the buyer of that payment's sales invoice, not the clinic. */
export async function sponsorshipBuyer(sponsorshipId: string, db: DbOrTx = getDb()): Promise<PlatformInvoiceBuyer | null> {
  const sid = hex(sponsorshipId);
  if (!sid) return null;
  const [row] = await db
    .select({ firstName: medicalRepresentatives.firstName, lastName: medicalRepresentatives.lastName, company: medicalRepresentatives.company, email: medicalRepresentatives.email })
    .from(clinicSponsorships)
    .innerJoin(medicalRepresentatives, eq(medicalRepresentatives.id, clinicSponsorships.repId))
    .where(eq(clinicSponsorships.id, sid))
    .limit(1);
  if (!row) return null;
  const name = `${row.firstName} ${row.lastName}`.trim();
  return { registeredName: row.company ? `${row.company} (${name})` : name, tin: '', address: '', email: row.email || '' };
}
