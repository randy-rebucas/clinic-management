import 'server-only';

import { aliasedTable, and, asc, count, desc, eq, gte, ilike, inArray, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { formatCode, nextSequence } from '@/lib/db/counters';
import { likeText } from '@/lib/db/search';
import { membershipReferrals, memberships, membershipTransactions, patients, patientTenants, users } from '@/lib/db/schema';
import { RENEWAL_DAYS, TIER, type MembershipStatusFilter, type MembershipSort, type MembershipTier } from '@/lib/memberships';

/**
 * Patient loyalty memberships (Postgres). Replaces models/Membership. The model's hooks live
 * here: a new membership gets the next MEM-000001 number, and every save sets the discount and
 * benefits from the tier. API shape: Mongoose's lean membership, `_id` for `id`, `patient` and
 * `referredBy` for the ids, null columns left out.
 */

export type MembershipRow = typeof memberships.$inferSelect;
export type MembershipDoc = Record<string, any> & { _id: string; membershipNumber: string; tier: MembershipTier; status: string; points: number };
type TransactionType = 'earn' | 'redeem' | 'expire' | 'adjustment';
type RelatedEntity = { type: 'visit' | 'appointment' | 'invoice'; id: string };

/** The patient already has a membership at this clinic (memberships_tenant_patient_uq). */
export class MembershipExistsError extends Error {
  constructor() {
    super('Patient already has a membership');
    this.name = 'MembershipExistsError';
  }
}

const lower = (id: string) => id.toLowerCase();
const hex = (id: unknown) => (typeof id === 'string' && isHexId(lower(id)) ? lower(id) : null);
const DAY = 86_400_000;
/** A date as a SQL parameter (raw fragments don't get the column's mapping). */
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

export function membershipDoc(row: Partial<MembershipRow>): MembershipDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    if (key === 'id') doc._id = value;
    else if (key === 'patientId') doc.patient = value;
    else if (key === 'referredById') doc.referredBy = value;
    else doc[key] = value;
  }
  return doc as MembershipDoc;
}

/** The patient is linked to this clinic. */
const linkedTo = (tenantId: string, patientColumn: SQL | typeof patients.id) =>
  sql`exists (select 1 from ${patientTenants} pt where pt.patient_id = ${patientColumn} and pt.tenant_id = ${tenantId})`;

type PatientBrief = { _id: string; firstName: string; lastName: string; patientCode?: string; phone?: string; email?: string };

/** These patients of this clinic, by id, with the fields asked for. */
async function patientBriefs(tenantId: string, ids: string[], withContact: boolean, db: DbOrTx): Promise<Map<string, PatientBrief>> {
  const valid = [...new Set(ids.filter(Boolean))];
  if (!valid.length) return new Map();
  const rows = await db
    .select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName, patientCode: patients.patientCode, phone: patients.phone, email: patients.email })
    .from(patients)
    .where(and(inArray(patients.id, valid), linkedTo(tenantId, patients.id)));
  return new Map(
    rows.map((r) => {
      const p: PatientBrief = { _id: r.id, firstName: r.firstName, lastName: r.lastName };
      if (r.patientCode) p.patientCode = r.patientCode;
      if (withContact) {
        if (r.phone) p.phone = r.phone;
        if (r.email) p.email = r.email;
      }
      return [r.id, p];
    })
  );
}

// ── The list ────────────────────────────────────────────────────────────────────────────────

const FAR_FUTURE = new Date('9999-12-31T00:00:00Z');

/** The list's status filter. "Active" still includes renewals due; "expired" includes active ones past their date. */
function statusWhere(status: MembershipStatusFilter, now: Date): SQL {
  const notPast = or(isNull(memberships.expiryDate), gte(memberships.expiryDate, now))!;
  switch (status) {
    case 'active':
      return and(eq(memberships.status, 'active'), notPast)!;
    case 'due':
      return and(eq(memberships.status, 'active'), gte(memberships.expiryDate, now), lte(memberships.expiryDate, new Date(now.getTime() + RENEWAL_DAYS * DAY)))!;
    case 'expired':
      return or(eq(memberships.status, 'expired'), and(eq(memberships.status, 'active'), lt(memberships.expiryDate, now)))!;
    default:
      return eq(memberships.status, status);
  }
}

export async function listMembershipPage(
  tenantId: string,
  f: { patientId?: string; tier?: string; status?: MembershipStatusFilter; search?: string; sort: MembershipSort; page: number; limit: number },
  db: DbOrTx = getDb()
) {
  const now = new Date();
  const where: (SQL | undefined)[] = [eq(memberships.tenantId, tenantId)];
  if (f.patientId) where.push(eq(memberships.patientId, lower(f.patientId)));
  if (f.tier) where.push(eq(memberships.tier, f.tier as MembershipTier));
  if (f.status) where.push(statusWhere(f.status, now));
  if (f.search) {
    const words = f.search.split(/\s+/).filter(Boolean).map(likeText);
    const person = and(
      ...words.map((w) => or(ilike(patients.firstName, w), ilike(patients.lastName, w), ilike(patients.patientCode, w)))
    );
    where.push(
      or(
        sql`exists (select 1 from ${patients} where ${patients.id} = ${memberships.patientId} and ${linkedTo(tenantId, patients.id)} and ${person})`,
        ilike(memberships.membershipNumber, likeText(f.search))
      )
    );
  }

  // The patient, when linked to this clinic.
  const p = aliasedTable(patients, 'p');
  const linked = sql`exists (select 1 from ${patientTenants} pt where pt.patient_id = ${p.id} and pt.tenant_id = ${tenantId})`;
  const order: SQL[] =
    f.sort === 'points'
      ? [desc(memberships.points), desc(memberships.id)]
      : f.sort === 'expiry'
        ? [asc(sql`coalesce(${memberships.expiryDate}, ${ts(FAR_FUTURE)})`), asc(memberships.id)]
        : f.sort === 'name'
          ? [asc(sql`lower(coalesce(${p.lastName}, ''))`), asc(sql`lower(coalesce(${p.firstName}, ''))`), asc(memberships.id)]
          : [desc(memberships.joinDate), desc(memberships.id)];

  const [rows, [{ n }]] = await Promise.all([
    db
      .select({
        m: {
          id: memberships.id,
          membershipNumber: memberships.membershipNumber,
          tier: memberships.tier,
          status: memberships.status,
          points: memberships.points,
          totalPointsEarned: memberships.totalPointsEarned,
          totalPointsRedeemed: memberships.totalPointsRedeemed,
          discountPercentage: memberships.discountPercentage,
          joinDate: memberships.joinDate,
          expiryDate: memberships.expiryDate,
          renewalDate: memberships.renewalDate,
        },
        p: { id: p.id, firstName: p.firstName, lastName: p.lastName, patientCode: p.patientCode, phone: p.phone },
        referralCount: sql<number>`(select count(*) from ${membershipReferrals} mr where mr.membership_id = "memberships"."id")`.mapWith(Number),
      })
      .from(memberships)
      .leftJoin(p, and(eq(p.id, memberships.patientId), linked))
      .where(and(...where))
      .orderBy(...order)
      .offset((f.page - 1) * f.limit)
      .limit(f.limit),
    db.select({ n: count() }).from(memberships).where(and(...where)),
  ]);
  return {
    rows: rows.map((r) => ({
      ...membershipDoc(r.m),
      patient: r.p?.id ? membershipDoc({ id: r.p.id, ...omitNull({ firstName: r.p.firstName, lastName: r.p.lastName, patientCode: r.p.patientCode, phone: r.p.phone }) }) : null,
      referralCount: r.referralCount,
    })),
    total: n,
  };
}

const omitNull = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;

// ── One membership ──────────────────────────────────────────────────────────────────────────

export async function getMembershipRow(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<MembershipRow | null> {
  const mid = hex(id);
  if (!mid) return null;
  const [row] = await db.select().from(memberships).where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, mid)));
  return row ?? null;
}

/** The patient's membership at this clinic. */
export async function membershipOfPatient(tenantId: string, patientId: string, db: DbOrTx = getDb()): Promise<MembershipRow | null> {
  const pid = hex(patientId);
  if (!pid) return null;
  const [row] = await db.select().from(memberships).where(and(eq(memberships.tenantId, tenantId), eq(memberships.patientId, pid)));
  return row ?? null;
}

/** The membership with its patient populated ({ firstName, lastName, patientCode }). */
export async function membershipWithPatient(tenantId: string, row: MembershipRow, db: DbOrTx = getDb()): Promise<MembershipDoc> {
  const people = await patientBriefs(tenantId, [row.patientId], false, db);
  return { ...membershipDoc(row), patient: people.get(row.patientId) ?? null };
}

/**
 * The record page: the member (with contact), who referred them and whom they referred (each
 * with their own membership here, if any), and the points history with who recorded each entry.
 */
export async function getMembershipDetail(tenantId: string, id: string, db: DbOrTx = getDb()) {
  const row = await getMembershipRow(tenantId, id, db);
  if (!row) return null;
  const [referralRows, txns] = await Promise.all([
    db.select({ patientId: membershipReferrals.patientId }).from(membershipReferrals).where(eq(membershipReferrals.membershipId, row.id)),
    db
      .select({ t: membershipTransactions, by: users.name })
      .from(membershipTransactions)
      .leftJoin(users, eq(users.id, membershipTransactions.performedById))
      .where(eq(membershipTransactions.membershipId, row.id))
      .orderBy(asc(membershipTransactions.position)),
  ]);
  const referralIds = referralRows.map((r) => r.patientId);
  const [member, people] = await Promise.all([
    patientBriefs(tenantId, [row.patientId], true, db),
    patientBriefs(tenantId, [...(row.referredById ? [row.referredById] : []), ...referralIds], false, db),
  ]);
  const related = [row.referredById, ...referralIds].filter((v): v is string => Boolean(v));
  const linked = related.length
    ? await db
        .select({ id: memberships.id, patientId: memberships.patientId, tier: memberships.tier })
        .from(memberships)
        .where(and(eq(memberships.tenantId, tenantId), inArray(memberships.patientId, related)))
    : [];
  const membershipOf = new Map(linked.map((m) => [m.patientId, { _id: m.id, tier: m.tier }]));
  const referrer = row.referredById ? people.get(row.referredById) : undefined;
  const { expiryRemindersSent: _s, expiryRemindersFor: _f, ...rest } = row;
  return {
    ...membershipDoc(rest),
    patient: member.get(row.patientId) ?? null,
    transactions: txns.map(({ t, by }) => ({
      type: t.type,
      points: t.points,
      description: t.description,
      relatedEntity: t.relatedEntityType && t.relatedEntityId ? { type: t.relatedEntityType, id: t.relatedEntityId } : undefined,
      by: by ?? null,
      createdAt: t.createdAt,
    })),
    referredBy: referrer ? { ...referrer, membership: membershipOf.get(referrer._id) ?? null } : null,
    referrals: referralIds
      .map((pid) => people.get(pid))
      .filter((p): p is PatientBrief => Boolean(p))
      .map((p) => ({ ...p, membership: membershipOf.get(p._id) ?? null })),
  };
}

// ── Writing ─────────────────────────────────────────────────────────────────────────────────

const tierTerms = (tier: MembershipTier) => ({ discountPercentage: TIER[tier].discount, benefits: [...TIER[tier].benefits] });

async function nextMembershipNumber(tenantId: string, db: DbOrTx): Promise<string> {
  const seq = await nextSequence(
    tenantId,
    'membership',
    async () => {
      const [row] = await db
        .select({ max: sql<string | null>`max((substring(${memberships.membershipNumber} from '^MEM-([0-9]+)$'))::bigint)` })
        .from(memberships)
        .where(eq(memberships.tenantId, tenantId));
      return Number(row?.max ?? 0);
    },
    db
  );
  return formatCode('MEM', seq);
}

async function addTransaction(
  membershipId: string,
  t: { type: TransactionType; points: number; description: string; relatedEntity?: RelatedEntity; performedById?: string; createdAt?: Date },
  db: DbOrTx
) {
  await db.insert(membershipTransactions).values({
    id: newId(),
    membershipId,
    position: sql`(select coalesce(max(position) + 1, 0) from ${membershipTransactions} where membership_id = ${membershipId})`,
    type: t.type,
    points: t.points,
    description: t.description,
    relatedEntityType: t.relatedEntity?.type ?? null,
    relatedEntityId: t.relatedEntity ? hex(t.relatedEntity.id) : null,
    performedById: t.performedById ? hex(t.performedById) : null,
    createdAt: t.createdAt ?? new Date(),
  });
}

/**
 * Enrol a patient. With a referrer (a member here), both get `bonus` points and the new member
 * is added to the referrer's referrals, all in one transaction.
 */
export async function createMembership(
  tenantId: string,
  input: { patientId: string; tier: MembershipTier; referredById?: string; expiryDate?: Date | null; performedById: string; bonus: number; referrerNote: string },
  db: DbOrTx = getDb()
): Promise<MembershipRow> {
  try {
    return await db.transaction(async (tx) => {
      const membershipNumber = await nextMembershipNumber(tenantId, tx);
      const referred = input.referredById ? lower(input.referredById) : null;
      const [row] = await tx
        .insert(memberships)
        .values({
          id: newId(),
          tenantId,
          patientId: lower(input.patientId),
          membershipNumber,
          tier: input.tier,
          status: 'active',
          points: referred ? input.bonus : 0,
          totalPointsEarned: referred ? input.bonus : 0,
          joinDate: new Date(),
          expiryDate: input.expiryDate ?? null,
          referredById: referred,
          ...tierTerms(input.tier),
        })
        .returning();
      if (referred) {
        await addTransaction(row.id, { type: 'earn', points: input.bonus, description: 'Welcome bonus (referred)', performedById: input.performedById }, tx);
        const [referrer] = await tx
          .update(memberships)
          .set({ points: sql`${memberships.points} + ${input.bonus}`, totalPointsEarned: sql`${memberships.totalPointsEarned} + ${input.bonus}`, updatedAt: new Date() })
          .where(and(eq(memberships.tenantId, tenantId), eq(memberships.patientId, referred)))
          .returning({ id: memberships.id });
        if (referrer) {
          await tx
            .insert(membershipReferrals)
            .values({ membershipId: referrer.id, patientId: row.patientId })
            .onConflictDoNothing();
          await addTransaction(referrer.id, { type: 'earn', points: input.bonus, description: input.referrerNote, performedById: input.performedById }, tx);
        }
      }
      return row;
    });
  } catch (error) {
    const e = pgError(error);
    if (e?.code === UNIQUE_VIOLATION && e.constraint === 'memberships_tenant_patient_uq') throw new MembershipExistsError();
    throw error;
  }
}

/** Save tier, status, dates and notes; discount and benefits follow the tier. Returns the row before and after. */
export async function updateMembership(
  tenantId: string,
  id: string,
  change: (current: MembershipRow) => Partial<Pick<MembershipRow, 'tier' | 'status' | 'expiryDate' | 'renewalDate' | 'notes'>> | { error: string; status: number },
  db: DbOrTx = getDb()
): Promise<{ before: MembershipRow; after: MembershipRow } | { error: string; status: number } | null> {
  const mid = hex(id);
  if (!mid) return null;
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(memberships).where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, mid))).for('update');
    if (!before) return null;
    const set = change(before);
    if ('error' in set) return set;
    const tier = (set.tier ?? before.tier) as MembershipTier;
    const [after] = await tx
      .update(memberships)
      .set({ ...set, ...tierTerms(tier), updatedAt: new Date() })
      .where(eq(memberships.id, mid))
      .returning();
    return { before, after };
  });
}

/**
 * Record points: the balance moves by `balanceChange` and the lifetime totals by `earned` /
 * `redeemed`. Earn and redeem need a membership that is active and in date (`inDateOnly`); the
 * balance never goes below 0. Returns 'not-found', the refusal with the membership as it stands, or the saved row.
 */
export async function recordPoints(
  tenantId: string,
  id: string,
  p: {
    type: Exclude<TransactionType, 'expire'>;
    entryPoints: number;
    balanceChange: number;
    earned?: number;
    redeemed?: number;
    description: string;
    relatedEntity?: RelatedEntity;
    performedById: string;
    inDateOnly: boolean;
  },
  db: DbOrTx = getDb()
): Promise<MembershipRow | 'not-found' | { refused: 'not-in-date' | 'short'; current: MembershipRow }> {
  const mid = hex(id);
  if (!mid) return 'not-found';
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(memberships).where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, mid))).for('update');
    if (!current) return 'not-found';
    const now = new Date();
    if (p.inDateOnly && (current.status !== 'active' || (current.expiryDate && current.expiryDate < now))) return { refused: 'not-in-date', current };
    if (p.balanceChange < 0 && current.points < -p.balanceChange) return { refused: 'short', current };
    const [row] = await tx
      .update(memberships)
      .set({
        points: sql`${memberships.points} + ${p.balanceChange}`,
        totalPointsEarned: sql`${memberships.totalPointsEarned} + ${p.earned ?? 0}`,
        totalPointsRedeemed: sql`${memberships.totalPointsRedeemed} + ${p.redeemed ?? 0}`,
        updatedAt: now,
      })
      .where(eq(memberships.id, mid))
      .returning();
    await addTransaction(mid, { type: p.type, points: p.entryPoints, description: p.description, relatedEntity: p.relatedEntity, performedById: p.performedById, createdAt: now }, tx);
    return row;
  });
}

// ── Insights ────────────────────────────────────────────────────────────────────────────────

export async function membershipInsights(tenantId: string, now: Date, windowDays: number, db: DbOrTx = getDb()) {
  const scope = eq(memberships.tenantId, tenantId);
  const horizon = new Date(now.getTime() + RENEWAL_DAYS * DAY);
  const since = new Date(now.getTime() - windowDays * DAY);
  const inDate = and(eq(memberships.status, 'active'), or(isNull(memberships.expiryDate), gte(memberships.expiryDate, now)));
  const shownStatus = sql<string>`case when ${memberships.status} = 'active' and ${memberships.expiryDate} < ${ts(now)} then 'expired' else ${memberships.status} end`;
  const dueWhere = and(scope, eq(memberships.status, 'active'), gte(memberships.expiryDate, now), lte(memberships.expiryDate, horizon));

  const [byTier, byStatus, [dueCount], dueNext, [lapsed], top, recent, [joined]] = await Promise.all([
    db
      .select({ tier: memberships.tier, count: count(), points: sql<number>`coalesce(sum(${memberships.points}), 0)`.mapWith(Number) })
      .from(memberships)
      .where(and(scope, inDate))
      .groupBy(memberships.tier),
    db.select({ status: shownStatus, count: count() }).from(memberships).where(scope).groupBy(sql`1`),
    db.select({ n: count() }).from(memberships).where(dueWhere),
    db
      .select({ id: memberships.id, patientId: memberships.patientId, tier: memberships.tier, expiryDate: memberships.expiryDate })
      .from(memberships)
      .where(dueWhere)
      .orderBy(asc(memberships.expiryDate), asc(memberships.id))
      .limit(4),
    db
      .select({ n: count() })
      .from(memberships)
      .where(and(scope, inArray(memberships.status, ['active', 'expired']), lt(memberships.expiryDate, now), gte(memberships.expiryDate, new Date(now.getTime() - RENEWAL_DAYS * DAY)))),
    db
      .select({ id: memberships.id, patientId: memberships.patientId, points: memberships.points, tier: memberships.tier })
      .from(memberships)
      .where(and(scope, inDate, sql`${memberships.points} > 0`))
      .orderBy(desc(memberships.points), asc(memberships.id))
      .limit(3),
    db
      .select({ type: membershipTransactions.type, points: sql<number>`coalesce(sum(${membershipTransactions.points}), 0)`.mapWith(Number), entries: count() })
      .from(membershipTransactions)
      .innerJoin(memberships, eq(memberships.id, membershipTransactions.membershipId))
      .where(and(scope, gte(membershipTransactions.createdAt, since)))
      .groupBy(membershipTransactions.type),
    db.select({ n: count() }).from(memberships).where(and(scope, gte(memberships.joinDate, since))),
  ]);
  const names = await patientBriefs(tenantId, [...dueNext, ...top].map((x) => x.patientId), false, db);
  const nameOf = (pid: string) => {
    const p = names.get(pid);
    return p ? `${p.firstName} ${p.lastName}` : 'Patient record unavailable';
  };
  return { byTier, byStatus, dueCount: dueCount.n, dueNext, lapsed: lapsed.n, top, recent, joined: joined.n, nameOf };
}

// ── Automations ─────────────────────────────────────────────────────────────────────────────

/** Active memberships ending between now and `until`, soonest first, with the member's contact details. */
export async function membershipsEndingSoon(tenantId: string, now: Date, until: Date, limit: number, db: DbOrTx = getDb()) {
  const rows = await db
    .select()
    .from(memberships)
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.status, 'active'), gte(memberships.expiryDate, now), lte(memberships.expiryDate, until)))
    .orderBy(asc(memberships.expiryDate), asc(memberships.id))
    .limit(limit);
  const people = await patientBriefs(tenantId, rows.map((r) => r.patientId), true, db);
  return rows.map((r) => ({ row: r, patient: people.get(r.patientId) ?? null }));
}

export async function setExpiryReminders(tenantId: string, id: string, sent: number[], forDate: Date, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(memberships)
    .set({ expiryRemindersSent: sent, expiryRemindersFor: forDate })
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, lower(id))));
}

/** Mark active memberships past their end date expired; returns how many. */
export async function expireLapsedMemberships(tenantId: string, now: Date, db: DbOrTx = getDb()): Promise<number> {
  const rows = await db
    .update(memberships)
    .set({ status: 'expired', updatedAt: now })
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.status, 'active'), lt(memberships.expiryDate, now)))
    .returning({ id: memberships.id });
  return rows.length;
}
