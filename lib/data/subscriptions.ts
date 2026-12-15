import 'server-only';

import { and, asc, count, desc, eq, gte, ilike, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { subMonths, subYears } from 'date-fns';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { likeText } from '@/lib/db/search';
import {
  clinicSponsorshipPayments,
  clinicSponsorships,
  medicalRepresentatives,
  roles,
  subscriptionOrders,
  tenantPayments,
  tenants,
  users,
} from '@/lib/db/schema';
import type { TenantAddress, TenantBillingProfile } from '@/lib/db/schema';

/**
 * A clinic's subscription (Postgres): the subscription columns of `tenants`, its payment history
 * (`tenant_payments`) and the checkout orders (`subscription_orders`). Replaces the Tenant
 * model's `subscription` subdocument and models/SubscriptionOrder. `subscriptionDoc` rebuilds
 * the subdocument's lean shape for the callers that read it whole.
 */

const lower = (id: string) => id.toLowerCase();
const hex = (id: unknown) => (typeof id === 'string' && isHexId(lower(id)) ? lower(id) : null);
/** A date as a SQL parameter (raw fragments don't get the column's mapping). */
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

/** Plans that never expire. A missing expiresAt on any other plan means expired. */
export const NON_EXPIRING_PLANS = ['lifetime', 'free'] as const;

export type BillingCycle = 'monthly' | 'yearly';
export type SubscriptionState = 'active' | 'cancelled' | 'expired';

export type PaymentEntry = {
  _id: string;
  transactionId: string;
  orderId: string;
  amount: number;
  currency: string;
  payerEmail?: string;
  plan: string;
  billingCycle: BillingCycle;
  months?: number;
  sponsorshipId?: string;
  status: 'completed' | 'refunded' | 'failed';
  paidAt: Date;
};

export type SponsorInfo = { sponsorshipId: string; repId: string; repName: string; company?: string };

/** The lean `tenant.subscription` shape. */
export type SubscriptionDoc = {
  plan?: string;
  status?: SubscriptionState;
  billingCycle?: BillingCycle;
  expiresAt?: Date;
  renewalAt?: Date;
  lastOrderId?: string;
  paypalOrderId?: string;
  trialWarningsSent?: number[];
  usageAlertLevels?: Record<string, number>;
  sponsor?: SponsorInfo;
  paymentHistory?: PaymentEntry[];
};

const subscriptionColumns = {
  id: tenants.id,
  subscriptionPlan: tenants.subscriptionPlan,
  subscriptionStatus: tenants.subscriptionStatus,
  subscriptionBillingCycle: tenants.subscriptionBillingCycle,
  subscriptionExpiresAt: tenants.subscriptionExpiresAt,
  subscriptionRenewalAt: tenants.subscriptionRenewalAt,
  subscriptionLastOrderId: tenants.subscriptionLastOrderId,
  subscriptionPaypalOrderId: tenants.subscriptionPaypalOrderId,
  subscriptionTrialWarningsSent: tenants.subscriptionTrialWarningsSent,
  subscriptionUsageAlertLevels: tenants.subscriptionUsageAlertLevels,
  sponsorSponsorshipId: tenants.sponsorSponsorshipId,
  sponsorRepId: tenants.sponsorRepId,
  sponsorRepName: tenants.sponsorRepName,
  sponsorCompany: tenants.sponsorCompany,
};
type SubscriptionRow = { [K in keyof typeof subscriptionColumns]: (typeof tenants.$inferSelect)[K] };

/**
 * The subdocument as Mongo had it, or undefined when the clinic never had one. The copy keeps
 * subscription_status set exactly when Mongo had a subscription (the column defaults to active).
 */
export function subscriptionDoc(row: SubscriptionRow, payments?: PaymentEntry[]): SubscriptionDoc | undefined {
  if (row.subscriptionStatus == null && row.subscriptionPlan == null && row.subscriptionExpiresAt == null) return undefined;
  const doc: SubscriptionDoc = {};
  if (row.subscriptionPlan != null) doc.plan = row.subscriptionPlan;
  if (row.subscriptionStatus != null) doc.status = row.subscriptionStatus;
  if (row.subscriptionBillingCycle != null) doc.billingCycle = row.subscriptionBillingCycle;
  if (row.subscriptionExpiresAt != null) doc.expiresAt = row.subscriptionExpiresAt;
  if (row.subscriptionRenewalAt != null) doc.renewalAt = row.subscriptionRenewalAt;
  if (row.subscriptionLastOrderId != null) doc.lastOrderId = row.subscriptionLastOrderId;
  if (row.subscriptionPaypalOrderId != null) doc.paypalOrderId = row.subscriptionPaypalOrderId;
  if (row.subscriptionTrialWarningsSent != null) doc.trialWarningsSent = row.subscriptionTrialWarningsSent;
  if (row.subscriptionUsageAlertLevels != null) doc.usageAlertLevels = row.subscriptionUsageAlertLevels;
  if (row.sponsorSponsorshipId && row.sponsorRepId) {
    doc.sponsor = {
      sponsorshipId: row.sponsorSponsorshipId,
      repId: row.sponsorRepId,
      repName: row.sponsorRepName ?? 'A medical representative',
      ...(row.sponsorCompany ? { company: row.sponsorCompany } : {}),
    };
  }
  if (payments) doc.paymentHistory = payments;
  return doc;
}

function paymentEntry(p: typeof tenantPayments.$inferSelect): PaymentEntry {
  return {
    _id: p.id,
    transactionId: p.transactionId,
    orderId: p.orderId,
    amount: p.amount,
    currency: p.currency,
    ...(p.payerEmail != null ? { payerEmail: p.payerEmail } : {}),
    plan: p.plan,
    billingCycle: p.billingCycle,
    ...(p.months != null ? { months: p.months } : {}),
    ...(p.sponsorshipId != null ? { sponsorshipId: p.sponsorshipId } : {}),
    status: p.status,
    paidAt: p.paidAt,
  };
}

/** The clinic's payment history, oldest first (Mongo array order). */
export async function tenantPaymentHistory(tenantId: string, db: DbOrTx = getDb()): Promise<PaymentEntry[]> {
  const id = hex(tenantId);
  if (!id) return [];
  const rows = await db.select().from(tenantPayments).where(eq(tenantPayments.tenantId, id)).orderBy(asc(tenantPayments.position));
  return rows.map(paymentEntry);
}

/**
 * The clinic's subscription. `found` is false when there is no such clinic; `subscription` is
 * undefined when it never had one.
 */
export async function getTenantSubscription(
  tenantId: string,
  opts: { withPayments?: boolean } = {},
  db: DbOrTx = getDb()
): Promise<{ found: boolean; subscription?: SubscriptionDoc }> {
  const id = hex(tenantId);
  if (!id) return { found: false };
  const [row] = await db.select(subscriptionColumns).from(tenants).where(eq(tenants.id, id)).limit(1);
  if (!row) return { found: false };
  const payments = opts.withPayments ? await tenantPaymentHistory(id, db) : undefined;
  return { found: true, subscription: subscriptionDoc(row as SubscriptionRow, payments) };
}

/** SQL form of "the subscription is active and in date" (lib/subscription isActive). */
export function activeSubscriptionWhere(now = new Date()): SQL {
  return and(
    eq(tenants.subscriptionStatus, 'active'),
    or(
      sql`${tenants.subscriptionExpiresAt} > ${ts(now)}`,
      and(isNull(tenants.subscriptionExpiresAt), inArray(tenants.subscriptionPlan, [...NON_EXPIRING_PLANS]))
    )
  )!;
}

// ── Orders ──────────────────────────────────────────────────────────────────

export type OrderRow = typeof subscriptionOrders.$inferSelect;
export type NewOrder = {
  orderId: string;
  tenantId: string;
  plan: string;
  billingCycle: BillingCycle;
  amount: number;
  currency: string;
  provider?: 'paymongo' | 'paypal';
  gatewayId?: string | null;
  months?: number | null;
  sponsorshipId?: string | null;
};

function orderValues(o: NewOrder) {
  return {
    id: newId(),
    orderId: o.orderId,
    tenantId: lower(o.tenantId),
    plan: o.plan,
    billingCycle: o.billingCycle,
    amount: o.amount,
    currency: o.currency,
    provider: o.provider ?? 'paymongo',
    gatewayId: o.gatewayId ?? null,
    months: o.months ?? null,
    sponsorshipId: o.sponsorshipId ? lower(o.sponsorshipId) : null,
  } as const;
}

export async function createSubscriptionOrder(o: NewOrder, db: DbOrTx = getDb()): Promise<void> {
  await db.insert(subscriptionOrders).values(orderValues(o));
}

/** Insert the order unless one with this order id exists (a lapsed checkout rebuilt from its metadata). */
export async function ensureSubscriptionOrder(o: NewOrder, db: DbOrTx = getDb()): Promise<void> {
  await db.insert(subscriptionOrders).values(orderValues(o)).onConflictDoNothing({ target: subscriptionOrders.orderId });
}

export async function findOrder(orderId: string, db: DbOrTx = getDb()): Promise<OrderRow | null> {
  const [row] = await db.select().from(subscriptionOrders).where(eq(subscriptionOrders.orderId, orderId)).limit(1);
  return row ?? null;
}

/** The clinic's own order (the return page). */
export async function findTenantOrder(orderId: string, tenantId: string, provider: 'paymongo' | 'paypal', db: DbOrTx = getDb()) {
  const id = hex(tenantId);
  if (!id) return null;
  const [row] = await db
    .select()
    .from(subscriptionOrders)
    .where(and(eq(subscriptionOrders.orderId, orderId), eq(subscriptionOrders.tenantId, id), eq(subscriptionOrders.provider, provider)))
    .limit(1);
  return row ?? null;
}

export async function setOrderStatus(orderId: string, status: OrderRow['status'], db: DbOrTx = getDb()): Promise<void> {
  await db.update(subscriptionOrders).set({ status, updatedAt: new Date() }).where(eq(subscriptionOrders.orderId, orderId));
}

/** The clinic's own checkouts still open: processing, or pending and younger than `since`. Newest first. */
export async function unfinishedOrders(tenantId: string, since: Date, limit = 5, db: DbOrTx = getDb()): Promise<OrderRow[]> {
  const id = hex(tenantId);
  if (!id) return [];
  return db
    .select()
    .from(subscriptionOrders)
    .where(
      and(
        eq(subscriptionOrders.tenantId, id),
        // A rep's sponsorship checkout is the rep's to finish, not the clinic's.
        isNull(subscriptionOrders.sponsorshipId),
        or(
          eq(subscriptionOrders.status, 'processing'),
          and(eq(subscriptionOrders.status, 'pending'), gte(subscriptionOrders.createdAt, since))
        )
      )
    )
    .orderBy(desc(subscriptionOrders.createdAt))
    .limit(limit);
}

// ── Applying and reversing payments ─────────────────────────────────────────

/** What the plan shows as its sponsor: the rep behind a sponsorship. */
export async function sponsorFor(sponsorshipId: string, db: DbOrTx = getDb()): Promise<SponsorInfo | null> {
  const id = hex(sponsorshipId);
  if (!id) return null;
  const [row] = await db
    .select({
      sponsorshipId: clinicSponsorships.id,
      repId: clinicSponsorships.repId,
      firstName: medicalRepresentatives.firstName,
      lastName: medicalRepresentatives.lastName,
      company: medicalRepresentatives.company,
    })
    .from(clinicSponsorships)
    .leftJoin(medicalRepresentatives, eq(medicalRepresentatives.id, clinicSponsorships.repId))
    .where(eq(clinicSponsorships.id, id))
    .limit(1);
  if (!row) return null;
  return {
    sponsorshipId: row.sponsorshipId,
    repId: row.repId,
    repName: row.firstName != null ? `${row.firstName} ${row.lastName ?? ''}`.trim() : 'A medical representative',
    ...(row.company ? { company: row.company } : {}),
  };
}

export type CapturedPayment = { transactionId?: string; amount?: number; currency?: string; payerEmail?: string };

export type ApplyOutcome =
  | { status: 'applied'; subscription: SubscriptionDoc }
  | { status: 'already'; subscription: SubscriptionDoc }
  | { status: 'no-tenant' };

/**
 * Record a paid order on the clinic's plan, once per order. The clinic row is locked, so two
 * deliveries of the same payment (the return page and the webhook) can't both extend it.
 * `periodEnd` gets the subscription as it stands and returns the new end date.
 */
export async function applyOrderPayment(
  order: OrderRow,
  payment: CapturedPayment,
  sponsor: SponsorInfo | null,
  periodEnd: (current: SubscriptionDoc, now: Date) => Date,
  now = new Date()
): Promise<ApplyOutcome> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx.select(subscriptionColumns).from(tenants).where(eq(tenants.id, order.tenantId)).for('update');
    if (!row) return { status: 'no-tenant' } as const;
    const payments = await tenantPaymentHistory(order.tenantId, tx);
    const current = subscriptionDoc(row as SubscriptionRow, payments) ?? { paymentHistory: payments };
    if (payments.some((p) => p.orderId === order.orderId && p.status !== 'failed')) {
      await setOrderStatus(order.orderId, 'completed', tx);
      return { status: 'already', subscription: current } as const;
    }

    const expiresAt = periodEnd(current, now);
    await tx.insert(tenantPayments).values({
      id: newId(),
      tenantId: order.tenantId,
      position: payments.length,
      transactionId: payment.transactionId || order.orderId,
      orderId: order.orderId,
      amount: payment.amount ?? order.amount,
      currency: payment.currency || order.currency,
      payerEmail: payment.payerEmail ?? null,
      plan: order.plan,
      billingCycle: order.billingCycle,
      months: order.months ?? null,
      sponsorshipId: order.sponsorshipId ?? null,
      status: 'completed',
      paidAt: now,
    });
    // A rep-sponsored payment names its sponsor on the plan; the clinic paying itself clears it.
    const [updated] = await tx
      .update(tenants)
      .set({
        subscriptionPlan: order.plan,
        subscriptionStatus: 'active',
        subscriptionBillingCycle: order.billingCycle,
        subscriptionExpiresAt: expiresAt,
        subscriptionRenewalAt: expiresAt,
        subscriptionLastOrderId: order.orderId,
        // Kept in step until the field is renamed (lib/subscription-order.ts).
        subscriptionPaypalOrderId: order.orderId,
        sponsorSponsorshipId: sponsor?.sponsorshipId ?? null,
        sponsorRepId: sponsor?.repId ?? null,
        sponsorRepName: sponsor?.repName ?? null,
        sponsorCompany: sponsor?.company ?? null,
        updatedAt: now,
      })
      .where(eq(tenants.id, order.tenantId))
      .returning(subscriptionColumns);
    await setOrderStatus(order.orderId, 'completed', tx);
    return { status: 'applied', subscription: subscriptionDoc(updated as SubscriptionRow, await tenantPaymentHistory(order.tenantId, tx))! } as const;
  });
}

export type ReverseOutcome = { tenantId?: string; reversed: boolean; payment?: PaymentEntry; cancelled?: boolean };

/**
 * Take back the paid time of a subscription payment refunded in full or charged back. The
 * payment's period comes off the paid-until date; the plan is cancelled when nothing paid for is
 * left, or when it was the payment for the current period. A partial refund changes nothing.
 * A sponsored payment is also marked refunded on its sponsorship, whose paid-through date moves
 * back (never past the plan's new end). All in one transaction, with the clinic row locked.
 */
export async function reverseTenantPayment(
  match: { transactionId?: string; orderId?: string },
  refunded: number | 'full',
  currentOrderId: (sub: SubscriptionDoc) => string | undefined,
  now = new Date()
): Promise<ReverseOutcome> {
  if (!match.transactionId && !match.orderId) return { reversed: false };
  return getDb().transaction(async (tx) => {
    const where = match.transactionId ? eq(tenantPayments.transactionId, match.transactionId) : eq(tenantPayments.orderId, match.orderId!);
    const [found] = await tx.select({ tenantId: tenantPayments.tenantId }).from(tenantPayments).where(where).orderBy(asc(tenantPayments.position)).limit(1);
    if (!found) return { reversed: false };
    const [row] = await tx.select(subscriptionColumns).from(tenants).where(eq(tenants.id, found.tenantId)).for('update');
    if (!row) return { reversed: false };
    const [p] = await tx
      .select()
      .from(tenantPayments)
      .where(and(eq(tenantPayments.tenantId, found.tenantId), where))
      .orderBy(asc(tenantPayments.position))
      .limit(1);
    const payment = p ? paymentEntry(p) : null;
    if (!payment || payment.status !== 'completed') return { tenantId: found.tenantId, reversed: false };
    if (refunded !== 'full' && refunded + 0.005 < Number(payment.amount)) return { tenantId: found.tenantId, reversed: false };

    const sub = subscriptionDoc(row as SubscriptionRow) ?? {};
    let expiresAt = sub.expiresAt ?? null;
    if (expiresAt) {
      expiresAt = payment.months
        ? subMonths(expiresAt, payment.months)
        : payment.billingCycle === 'yearly'
          ? subYears(expiresAt, 1)
          : subMonths(expiresAt, 1);
    }
    const cancel = !expiresAt || expiresAt <= now || payment.orderId === currentOrderId(sub);
    // The refunded sponsorship no longer pays for anything on the plan.
    const dropSponsor = cancel && !!payment.sponsorshipId && sub.sponsor?.sponsorshipId === payment.sponsorshipId;

    await tx.update(tenantPayments).set({ status: 'refunded' }).where(eq(tenantPayments.id, payment._id));
    await tx
      .update(tenants)
      .set({
        ...(sub.expiresAt ? { subscriptionExpiresAt: expiresAt, subscriptionRenewalAt: expiresAt } : {}),
        ...(cancel ? { subscriptionStatus: 'cancelled' as const } : {}),
        ...(dropSponsor ? { sponsorSponsorshipId: null, sponsorRepId: null, sponsorRepName: null, sponsorCompany: null } : {}),
        updatedAt: now,
      })
      .where(eq(tenants.id, found.tenantId));

    if (payment.sponsorshipId) {
      // Take its months off the sponsorship's own paid-through (time the clinic paid for itself isn't the sponsor's).
      const [s] = await tx
        .select({ paidThrough: clinicSponsorships.paidThrough })
        .from(clinicSponsorships)
        .where(eq(clinicSponsorships.id, payment.sponsorshipId))
        .for('update');
      if (s) {
        const planEnd = cancel || !expiresAt ? null : expiresAt;
        let paidThrough: Date | null = null;
        if (planEnd && s.paidThrough) {
          const back = subMonths(s.paidThrough, payment.months || (payment.billingCycle === 'yearly' ? 12 : 1));
          paidThrough = back < planEnd ? back : planEnd;
        }
        const marked = await tx
          .update(clinicSponsorshipPayments)
          .set({ refundedAt: now })
          .where(
            and(
              eq(clinicSponsorshipPayments.sponsorshipId, payment.sponsorshipId),
              eq(clinicSponsorshipPayments.orderId, payment.orderId),
              isNull(clinicSponsorshipPayments.refundedAt)
            )
          )
          .returning({ id: clinicSponsorshipPayments.id });
        if (marked.length) {
          await tx.update(clinicSponsorships).set({ paidThrough, updatedAt: now }).where(eq(clinicSponsorships.id, payment.sponsorshipId));
        }
      }
    }
    return { tenantId: found.tenantId, reversed: true, payment, cancelled: cancel };
  });
}

// ── Platform changes and automations ─────────────────────────────────────────

/** The clinic's status and paid-until date (the platform console's account changes). */
export async function tenantAccountState(tenantId: string, db: DbOrTx = getDb()) {
  const id = hex(tenantId);
  if (!id) return null;
  const [row] = await db
    .select({ status: tenants.status, expiresAt: tenants.subscriptionExpiresAt, subscriptionStatus: tenants.subscriptionStatus })
    .from(tenants)
    .where(eq(tenants.id, id))
    .limit(1);
  return row ?? null;
}

/**
 * A platform admin's change to a clinic: its status, and/or a new paid-until date (which
 * reopens an expired plan). Suspending ends every session in the clinic.
 */
export async function updateTenantAccount(
  tenantId: string,
  change: { status?: 'active' | 'suspended'; expiresAt?: Date; reopen?: boolean }
): Promise<void> {
  const id = lower(tenantId);
  await getDb().transaction(async (tx) => {
    await tx
      .update(tenants)
      .set({
        ...(change.status ? { status: change.status } : {}),
        ...(change.expiresAt ? { subscriptionExpiresAt: change.expiresAt } : {}),
        ...(change.reopen ? { subscriptionStatus: 'active' as const } : {}),
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, id));
    if (change.status === 'suspended') {
      await tx.update(users).set({ sessionVersion: sql`${users.sessionVersion} + 1` }).where(eq(users.tenantId, id));
    }
  });
}

export type TenantPlanRow = { id: string; name: string; subscription?: SubscriptionDoc };

const planColumns = { ...subscriptionColumns, name: tenants.name };
const planRow = (r: SubscriptionRow & { name: string }): TenantPlanRow => ({ id: r.id, name: r.name, subscription: subscriptionDoc(r) });

/** One clinic with its subscription (no payments), for the automations. */
export async function getTenantPlan(tenantId: string, db: DbOrTx = getDb()): Promise<TenantPlanRow | null> {
  const id = hex(tenantId);
  if (!id) return null;
  const [row] = await db.select(planColumns).from(tenants).where(eq(tenants.id, id)).limit(1);
  return row ? planRow(row as SubscriptionRow & { name: string }) : null;
}

/** Clinics on an active trial whose end falls in [from, to] (from may be null for "already ended"). */
export async function trialsEndingBetween(from: Date | null, to: Date, db: DbOrTx = getDb()): Promise<TenantPlanRow[]> {
  const rows = await db
    .select(planColumns)
    .from(tenants)
    .where(
      and(
        eq(tenants.subscriptionPlan, 'trial'),
        eq(tenants.subscriptionStatus, 'active'),
        lte(tenants.subscriptionExpiresAt, to),
        from ? gte(tenants.subscriptionExpiresAt, from) : undefined
      )
    )
    .orderBy(asc(tenants.id));
  return rows.map((r) => planRow(r as SubscriptionRow & { name: string }));
}

/** Mark a trial ended (status expired). */
export async function expireTrial(tenantId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(tenants).set({ subscriptionStatus: 'expired', updatedAt: new Date() }).where(eq(tenants.id, lower(tenantId)));
}

/** Add the warning days just sent to trialWarningsSent ($addToSet). */
export async function addTrialWarningsSent(tenantId: string, days: number[], db: DbOrTx = getDb()): Promise<void> {
  if (!days.length) return;
  await db
    .update(tenants)
    .set({
      subscriptionTrialWarningsSent: sql`(select array_agg(distinct d order by d) from unnest(coalesce(${tenants.subscriptionTrialWarningsSent}, '{}'::int[]) || ${sql.raw(`ARRAY[${days.map((d) => Math.trunc(d)).join(',')}]`)}::int[]) d)`,
      updatedAt: new Date(),
    })
    .where(eq(tenants.id, lower(tenantId)));
}

export async function setUsageAlertLevels(tenantId: string, levels: Record<string, number>, db: DbOrTx = getDb()): Promise<void> {
  await db.update(tenants).set({ subscriptionUsageAlertLevels: levels, updatedAt: new Date() }).where(eq(tenants.id, lower(tenantId)));
}

/** Active clinics whose subscription status is active (the usage alert run). */
export async function activeSubscribedTenantIds(db: DbOrTx = getDb()): Promise<string[]> {
  const rows = await db
    .select({ id: tenants.id })
    .from(tenants)
    .where(and(eq(tenants.status, 'active'), eq(tenants.subscriptionStatus, 'active')))
    .orderBy(asc(tenants.id));
  return rows.map((r) => r.id);
}

// ── The clinic's billing page and profile ───────────────────────────────────

export type BillingTenant = {
  name: string;
  displayName: string | null;
  email: string | null;
  address: TenantAddress | null;
  billingProfile: TenantBillingProfile | null;
  createdAt: Date;
  subscription?: SubscriptionDoc;
};

/** What the subscription page and the sales invoice need of the clinic. */
export async function getBillingTenant(tenantId: string, opts: { withPayments?: boolean } = {}, db: DbOrTx = getDb()): Promise<BillingTenant | null> {
  const id = hex(tenantId);
  if (!id) return null;
  const [row] = await db
    .select({
      ...subscriptionColumns,
      name: tenants.name,
      displayName: tenants.displayName,
      email: tenants.email,
      address: tenants.address,
      billingProfile: tenants.billingProfile,
      createdAt: tenants.createdAt,
    })
    .from(tenants)
    .where(eq(tenants.id, id))
    .limit(1);
  if (!row) return null;
  const payments = opts.withPayments ? await tenantPaymentHistory(id, db) : undefined;
  return {
    name: row.name,
    displayName: row.displayName,
    email: row.email,
    address: row.address,
    billingProfile: row.billingProfile,
    createdAt: row.createdAt,
    subscription: subscriptionDoc(row as SubscriptionRow, payments),
  };
}

export async function setBillingProfile(tenantId: string, profile: TenantBillingProfile, db: DbOrTx = getDb()): Promise<void> {
  await db.update(tenants).set({ billingProfile: profile, updatedAt: new Date() }).where(eq(tenants.id, lower(tenantId)));
}

// ── Public clinic lists ─────────────────────────────────────────────────────

/** Every active clinic's name, display name and subdomain (Mongo lean shape). */
export async function listActiveClinics(db: DbOrTx = getDb()) {
  const rows = await db
    .select({ id: tenants.id, name: tenants.name, displayName: tenants.displayName, subdomain: tenants.subdomain })
    .from(tenants)
    .where(eq(tenants.status, 'active'))
    .orderBy(asc(tenants.id));
  return rows.map((t) => ({ _id: t.id, name: t.name, ...(t.displayName != null ? { displayName: t.displayName } : {}), subdomain: t.subdomain }));
}

/** The paginated public directory: active clinics, searched by name/display name/subdomain and city. */
export async function clinicDirectoryPage(opts: { search?: string; city?: string; page: number; limit: number }, db: DbOrTx = getDb()) {
  const conds: (SQL | undefined)[] = [eq(tenants.status, 'active')];
  if (opts.search) {
    const p = likeText(opts.search);
    conds.push(or(ilike(tenants.name, p), ilike(tenants.displayName, p), ilike(tenants.subdomain, p)));
  }
  if (opts.city) conds.push(sql`${tenants.address}->>'city' ilike ${likeText(opts.city)}`);
  const where = and(...conds);
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: tenants.id,
        name: tenants.name,
        displayName: tenants.displayName,
        subdomain: tenants.subdomain,
        address: tenants.address,
        logo: sql<string | null>`${tenants.settings}->>'logo'`,
      })
      .from(tenants)
      .where(where)
      .orderBy(asc(tenants.name), asc(tenants.id))
      .offset((opts.page - 1) * opts.limit)
      .limit(opts.limit),
    db.select({ total: count() }).from(tenants).where(where),
  ]);
  return { rows, total: Number(total) };
}

const publicColumns = {
  id: tenants.id,
  name: tenants.name,
  displayName: tenants.displayName,
  subdomain: tenants.subdomain,
  phone: tenants.phone,
  address: tenants.address,
};

/** The active clinic on this subdomain, as the public picker shows it. */
export async function publicClinicBySubdomain(subdomain: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select(publicColumns)
    .from(tenants)
    .where(and(eq(tenants.subdomain, subdomain), eq(tenants.status, 'active')))
    .limit(1);
  return row ?? null;
}

/** Active clinics with a current subscription, by name. */
export async function publicSubscribedClinics(now = new Date(), db: DbOrTx = getDb()) {
  return db
    .select(publicColumns)
    .from(tenants)
    .where(and(eq(tenants.status, 'active'), activeSubscriptionWhere(now)))
    .orderBy(asc(tenants.name), asc(tenants.id));
}

/** A clinic by subdomain, whatever its status, with what the validation endpoint checks. */
export async function clinicForValidation(subdomain: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({
      ...subscriptionColumns,
      name: tenants.name,
      displayName: tenants.displayName,
      subdomain: tenants.subdomain,
      status: tenants.status,
      address: tenants.address,
      logo: sql<string | null>`${tenants.settings}->>'logo'`,
    })
    .from(tenants)
    .where(eq(tenants.subdomain, subdomain))
    .limit(1);
  if (!row) return null;
  return { ...row, subscription: subscriptionDoc(row as SubscriptionRow) };
}

// ── View as clinic ──────────────────────────────────────────────────────────

/** The clinic's subdomain and status. */
export async function tenantSubdomainAndStatus(tenantId: string, db: DbOrTx = getDb()) {
  const id = hex(tenantId);
  if (!id) return null;
  const [row] = await db.select({ subdomain: tenants.subdomain, status: tenants.status }).from(tenants).where(eq(tenants.id, id)).limit(1);
  return row ?? null;
}

/**
 * An active admin or owner of the clinic: `userId` when given, else the longest-standing one.
 */
export async function findActiveClinicAdmin(tenantId: string, userId?: string, db: DbOrTx = getDb()) {
  const id = hex(tenantId);
  if (!id) return null;
  const uid = userId ? hex(userId) : null;
  if (userId && !uid) return null;
  const [row] = await db
    .select({ id: users.id, email: users.email, sessionVersion: users.sessionVersion, roleId: users.roleId, roleName: roles.name })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(
      and(
        eq(users.tenantId, id),
        eq(users.status, 'active'),
        // roles.name has no 'owner' in Postgres (roles_name_chk); Mongo matched admin or owner.
        eq(roles.name, 'admin'),
        uid ? eq(users.id, uid) : undefined
      )
    )
    .orderBy(asc(users.createdAt), asc(users.id))
    .limit(1);
  return row ?? null;
}

/** An active user of the clinic with their role (any role: the hand-off named them). */
export async function findActiveTenantUserWithRole(tenantId: string, userId: string, db: DbOrTx = getDb()) {
  const id = hex(tenantId);
  const uid = hex(userId);
  if (!id || !uid) return null;
  const [row] = await db
    .select({ id: users.id, email: users.email, sessionVersion: users.sessionVersion, roleId: users.roleId, roleName: roles.name })
    .from(users)
    .leftJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(users.id, uid), eq(users.tenantId, id), eq(users.status, 'active')))
    .limit(1);
  return row ?? null;
}

