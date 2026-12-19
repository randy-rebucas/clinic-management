import 'server-only';

import { and, asc, count, eq, gte, inArray, isNotNull, max, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { appointments, medicalRepresentatives, patientTenants, platformInvoices, roles, tenantPayments, tenants, users } from '@/lib/db/schema';
import type { PlatformTenantRow } from '@/lib/platform-metrics';
import { subscriptionDoc, type PaymentEntry } from '@/lib/data/subscriptions';

/**
 * The platform console's reads of every clinic (Postgres): the tenant rows with their plans and
 * payments for the metrics, staff counts, one clinic's usage, and the rep referral picture.
 */

export type ConsoleTenantRow = PlatformTenantRow & {
  displayName?: string;
  email?: string;
  phone?: string;
  referral?: { code: string; repId: string; at?: Date };
  subscription?: PlatformTenantRow['subscription'] & { paymentHistory?: PaymentEntry[] };
};

const tenantColumns = {
  id: tenants.id,
  name: tenants.name,
  displayName: tenants.displayName,
  subdomain: tenants.subdomain,
  status: tenants.status,
  createdAt: tenants.createdAt,
  email: tenants.email,
  phone: tenants.phone,
  referralCode: tenants.referralCode,
  referralRepId: tenants.referralRepId,
  referralAt: tenants.referralAt,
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

async function toRows(rows: (typeof tenants.$inferSelect)[] | any[], db: DbOrTx): Promise<ConsoleTenantRow[]> {
  if (!rows.length) return [];
  const payments = await db
    .select()
    .from(tenantPayments)
    .where(inArray(tenantPayments.tenantId, rows.map((r) => r.id)))
    .orderBy(asc(tenantPayments.tenantId), asc(tenantPayments.position));
  const byTenant = new Map<string, PaymentEntry[]>();
  for (const p of payments) {
    const list = byTenant.get(p.tenantId) ?? [];
    list.push({
      _id: p.id,
      transactionId: p.transactionId,
      orderId: p.orderId,
      amount: p.amount,
      currency: p.currency,
      plan: p.plan,
      billingCycle: p.billingCycle,
      ...(p.months != null ? { months: p.months } : {}),
      ...(p.sponsorshipId != null ? { sponsorshipId: p.sponsorshipId } : {}),
      status: p.status,
      paidAt: p.paidAt,
    });
    byTenant.set(p.tenantId, list);
  }
  return rows.map((r) => ({
    _id: r.id,
    name: r.name,
    ...(r.displayName != null ? { displayName: r.displayName } : {}),
    subdomain: r.subdomain,
    status: r.status,
    createdAt: r.createdAt,
    ...(r.email != null ? { email: r.email } : {}),
    ...(r.phone != null ? { phone: r.phone } : {}),
    ...(r.referralRepId ? { referral: { code: r.referralCode ?? '', repId: r.referralRepId, ...(r.referralAt ? { at: r.referralAt } : {}) } } : {}),
    subscription: subscriptionDoc(r, byTenant.get(r.id) ?? []),
  }));
}

/** Every clinic, with its plan and payment history. */
export async function allConsoleTenants(db: DbOrTx = getDb()): Promise<ConsoleTenantRow[]> {
  const rows = await db.select(tenantColumns).from(tenants).orderBy(asc(tenants.id));
  return toRows(rows, db);
}

/** One clinic, with its plan and payment history. */
export async function consoleTenant(id: string, db: DbOrTx = getDb()): Promise<ConsoleTenantRow | null> {
  if (!isHexId(id.toLowerCase())) return null;
  const rows = await db.select(tenantColumns).from(tenants).where(eq(tenants.id, id.toLowerCase())).limit(1);
  return rows.length ? (await toRows(rows, db))[0] : null;
}

/** Clinics a rep referred (they carry a referral rep). */
export async function referredConsoleTenants(db: DbOrTx = getDb()): Promise<ConsoleTenantRow[]> {
  const rows = await db.select(tenantColumns).from(tenants).where(isNotNull(tenants.referralRepId)).orderBy(asc(tenants.id));
  return toRows(rows, db);
}

/** Active staff per clinic and their latest sign-in. */
export async function staffStatsByTenant(ids: string[], db: DbOrTx = getDb()): Promise<Map<string, { staff: number; lastLogin: Date | null }>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({ tenantId: users.tenantId, staff: count(), lastLogin: max(users.lastLogin) })
    .from(users)
    .where(and(inArray(users.tenantId, ids), eq(users.status, 'active')))
    .groupBy(users.tenantId);
  return new Map(rows.map((r) => [r.tenantId!, { staff: Number(r.staff), lastLogin: r.lastLogin ?? null }]));
}

/** One clinic's usage for the console: staff, patients, appointments, admins and sales invoices. */
export async function consoleTenantUsage(
  tenantId: string,
  window: { createdSince: Date; firstWeek: Date; weekEnd: Date },
  db: DbOrTx = getDb()
) {
  const id = tenantId.toLowerCase();
  const when = sql`coalesce(${appointments.appointmentDate}, ${appointments.scheduledAt})`;
  const [[staff], [patients], [appts], admins, invoices, weekly] = await Promise.all([
    db.select({ n: count() }).from(users).where(and(eq(users.tenantId, id), eq(users.status, 'active'))),
    db.select({ n: count() }).from(patientTenants).where(eq(patientTenants.tenantId, id)),
    db.select({ n: count() }).from(appointments).where(and(eq(appointments.tenantId, id), gte(appointments.createdAt, window.createdSince))),
    db
      .select({ id: users.id, name: users.name, email: users.email, lastLogin: users.lastLogin })
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      .where(and(eq(users.tenantId, id), eq(users.status, 'active'), eq(roles.name, 'admin')))
      .orderBy(asc(users.createdAt), asc(users.id))
      .limit(10),
    db
      .select({
        id: platformInvoices.id,
        orderId: platformInvoices.orderId,
        serialNo: platformInvoices.serialNo,
        status: platformInvoices.status,
        heldReason: platformInvoices.heldReason,
        emailedAt: platformInvoices.emailedAt,
      })
      .from(platformInvoices)
      .where(eq(platformInvoices.tenantId, id)),
    // Older appointments carry appointmentDate, newer ones scheduledAt; either can be set.
    db
      .select({
        week: sql<string>`to_char(date_trunc('week', ${when} at time zone 'UTC'), 'YYYY-MM-DD"T"00:00:00.000"Z"')`,
        n: count(),
      })
      .from(appointments)
      .where(and(eq(appointments.tenantId, id), sql`${when} >= ${window.firstWeek.toISOString()}::timestamptz`, sql`${when} < ${window.weekEnd.toISOString()}::timestamptz`))
      .groupBy(sql`1`),
  ]);
  return {
    staff: Number(staff.n),
    patients: Number(patients.n),
    appointments30d: Number(appts.n),
    admins,
    invoices,
    weekCounts: new Map(weekly.map((w) => [w.week, Number(w.n)])),
  };
}

/** Reps' names and companies by id. */
export async function repNamesById(ids: string[], db: DbOrTx = getDb()) {
  const wanted = [...new Set(ids)].filter((id) => isHexId(id));
  if (!wanted.length) return new Map<string, { firstName: string; lastName: string; company: string }>();
  const rows = await db
    .select({ id: medicalRepresentatives.id, firstName: medicalRepresentatives.firstName, lastName: medicalRepresentatives.lastName, company: medicalRepresentatives.company })
    .from(medicalRepresentatives)
    .where(inArray(medicalRepresentatives.id, wanted));
  return new Map(rows.map((r) => [r.id, r]));
}
