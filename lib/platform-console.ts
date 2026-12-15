import 'server-only';
import {
  announcementReadCounts,
  announcementWindow,
  openSupportRequestsForStats,
  recentAnnouncements,
  supportFirstReplies,
  supportQueuePage,
  supportRequestCounts,
  supportTicket,
  tenantSupportTickets,
  type SupportCategory,
  type SupportQueueItem,
  type SupportReplyAuthor,
  type SupportStatus,
} from '@/lib/data/support';
import { escapeRegex } from '@/lib/api/validate';
import { getPlanPricing } from '@/lib/platform-config';
import { supportWaitingCount } from '@/lib/support-chat';
import { isHexId } from '@/lib/db/ids';
import { clinicDisplayNames } from '@/lib/data/tenants';
import {
  allConsoleTenants,
  consoleTenant,
  consoleTenantUsage,
  referredConsoleTenants,
  repNamesById,
  staffStatsByTenant,
  type ConsoleTenantRow,
} from '@/lib/data/platform-console';
import {
  computePlatformMetrics,
  isPaidPlan,
  lifecycleOf,
  monthlyValue,
  MRR_CURRENCY,
  type PlatformMetrics,
  type PlatformTenantRow,
  type TenantLifecycle,
} from '@/lib/platform-metrics';

/**
 * Loaders for the platform console pages. Every value returned is plain JSON. Clinics, plans,
 * staff and usage come from lib/data/platform-console.ts; support requests and announcements
 * from lib/data/support.ts.
 */

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

async function allTenants(): Promise<ConsoleTenantRow[]> {
  return allConsoleTenants();
}

// ── Overview ──────────────────────────────────────────────────────────────────

export interface PlatformOverview {
  metrics: PlatformMetrics;
  recentSignups: Array<{ id: string; name: string; subdomain: string; createdAt: string; lifecycle: TenantLifecycle }>;
  support: { open: number; waiting: number; chatsUnread: number };
  /** Trials ending and cancelling plans ending within ATTENTION_DAYS, soonest first. */
  attention: { trialsEnding: AttentionClinic[]; cancelling: AttentionClinic[] };
}

export interface AttentionClinic { id: string; name: string; expiresAt: string }

export const ATTENTION_DAYS = 7;

export async function loadPlatformOverview(): Promise<PlatformOverview> {
  const now = new Date();
  const tenants = await allTenants();
  const [{ open, waiting }, chatsUnread] = await Promise.all([supportRequestCounts(), supportWaitingCount()]);
  const recentSignups = [...tenants]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 8)
    .map((t) => ({
      id: t._id,
      name: t.displayName || t.name,
      subdomain: t.subdomain,
      createdAt: iso(t.createdAt)!,
      lifecycle: lifecycleOf(t, now),
    }));
  const horizon = now.getTime() + ATTENTION_DAYS * 24 * 60 * 60 * 1000;
  const endingSoon = (life: TenantLifecycle) =>
    tenants
      .filter((t) => t.subscription?.expiresAt && new Date(t.subscription.expiresAt).getTime() <= horizon && lifecycleOf(t, now) === life)
      .sort((a, b) => new Date(a.subscription!.expiresAt!).getTime() - new Date(b.subscription!.expiresAt!).getTime())
      .map((t) => ({ id: t._id, name: t.displayName || t.name, expiresAt: iso(t.subscription!.expiresAt)! }));
  return {
    metrics: computePlatformMetrics(tenants, now, 6, await getPlanPricing()),
    recentSignups,
    support: { open, waiting, chatsUnread },
    attention: { trialsEnding: endingSoon('trial'), cancelling: endingSoon('cancelling') },
  };
}

// ── Clinics list ──────────────────────────────────────────────────────────────

export interface PlatformTenantListRow {
  id: string;
  name: string;
  subdomain: string;
  plan: string;
  billingCycle: string | null;
  lifecycle: TenantLifecycle;
  mrr: number;
  expiresAt: string | null;
  createdAt: string;
  staff: number;
  lastStaffLogin: string | null;
}

export interface PlatformTenantList {
  rows: PlatformTenantListRow[];
  total: number;
  page: number;
  pageSize: number;
  counts: Record<TenantLifecycle | 'all', number>;
  /** ISO code each row's mrr is in. */
  currency: string;
  /** MRR of every clinic matching the search and state, not just this page. */
  mrrTotal: number;
  asOf: string;
}

export type ClinicSort = 'newest' | 'oldest' | 'name' | 'mrr' | 'ends';
export const CLINIC_SORTS: ClinicSort[] = ['newest', 'oldest', 'name', 'mrr', 'ends'];

export async function loadPlatformTenants(opts: { q?: string; lifecycle?: TenantLifecycle | ''; page?: number; sort?: ClinicSort }): Promise<PlatformTenantList> {
  const now = new Date();
  const pageSize = 25;
  const page = Math.max(1, opts.page ?? 1);
  const pricing = await getPlanPricing();
  let tenants = await allTenants();

  const q = opts.q?.trim();
  if (q) {
    const re = new RegExp(escapeRegex(q), 'i');
    tenants = tenants.filter((t) => re.test(t.name) || re.test(t.subdomain) || re.test(t.displayName ?? '') || re.test(t.email ?? ''));
  }

  const counts = { all: tenants.length, paying: 0, cancelling: 0, trial: 0, 'trial-ended': 0, lapsed: 0, suspended: 0 };
  const withLife = tenants.map((t) => ({ t, life: lifecycleOf(t, now), mrr: monthlyValue(t, now, pricing) }));
  for (const { life } of withLife) counts[life]++;

  const filtered = opts.lifecycle ? withLife.filter((x) => x.life === opts.lifecycle) : withLife;
  type Row = (typeof withLife)[number];
  const created = (x: Row) => new Date(x.t.createdAt).getTime();
  // Period end ascending; clinics without one go last.
  const ends = (x: Row) => (x.t.subscription?.expiresAt ? new Date(x.t.subscription.expiresAt).getTime() : Infinity);
  const name = (x: Row) => (x.t.displayName || x.t.name || '').toLowerCase();
  const order: Record<ClinicSort, (a: Row, b: Row) => number> = {
    newest: (a, b) => created(b) - created(a),
    oldest: (a, b) => created(a) - created(b),
    name: (a, b) => name(a).localeCompare(name(b)),
    mrr: (a, b) => b.mrr - a.mrr || created(b) - created(a),
    ends: (a, b) => ends(a) - ends(b),
  };
  filtered.sort(order[opts.sort ?? 'newest']);
  const pageRows = filtered.slice((page - 1) * pageSize, page * pageSize);

  const staffBy = await staffStatsByTenant(pageRows.map((x) => x.t._id));

  return {
    rows: pageRows.map(({ t, life, mrr }) => ({
      id: t._id,
      name: t.displayName || t.name,
      subdomain: t.subdomain,
      plan: t.subscription?.plan || 'trial',
      billingCycle: t.subscription?.billingCycle ?? null,
      lifecycle: life,
      mrr,
      expiresAt: iso(t.subscription?.expiresAt),
      createdAt: iso(t.createdAt)!,
      staff: staffBy.get(t._id)?.staff ?? 0,
      lastStaffLogin: iso(staffBy.get(t._id)?.lastLogin),
    })),
    total: filtered.length,
    page,
    pageSize,
    counts,
    currency: MRR_CURRENCY,
    mrrTotal: Math.round(filtered.reduce((a, x) => a + x.mrr, 0) * 100) / 100,
    asOf: now.toISOString(),
  };
}

// ── One clinic ────────────────────────────────────────────────────────────────

export interface PlatformTenantDetail {
  id: string;
  name: string;
  displayName: string | null;
  subdomain: string;
  email: string | null;
  phone: string | null;
  status: 'active' | 'inactive' | 'suspended';
  createdAt: string;
  lifecycle: TenantLifecycle;
  mrr: number;
  mrrCurrency: string;
  subscription: {
    plan: string;
    status: string;
    billingCycle: string | null;
    expiresAt: string | null;
  };
  payments: Array<{
    transactionId: string;
    amount: number;
    currency: string;
    plan: string;
    billingCycle: string;
    status: string;
    paidAt: string;
    /** DevCom Digital's sales invoice for it: issued, cancelled, or waiting (held, with why). */
    invoice: { id: string; serialNo: string | null; status: string; heldReason: string | null; emailedAt: string | null } | null;
  }>;
  usage: {
    staff: number;
    patients: number;
    appointments30d: number;
    /** Appointments by the week they're for, the last ACTIVITY_WEEKS weeks (Monday starts), oldest first. */
    appointmentsByWeek: Array<{ weekStart: string; count: number }>;
  };
  /** Share of the current trial or paid period used, 0–1: from sign-up or the latest completed payment to expiresAt. */
  periodProgress: number | null;
  /** Completed payments, summed per currency. */
  lifetimeRevenue: Array<{ currency: string; amount: number }>;
  admins: Array<{ id: string; name: string; email: string; lastLogin: string | null }>;
  tickets: Array<{ id: string; subject: string; status: SupportStatus; lastActivityAt: string }>;
}

export const ACTIVITY_WEEKS = 12;

/** UTC midnight on the Monday of d's week. */
function weekStart(d: Date): Date {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x;
}

export async function loadPlatformTenant(id: string): Promise<PlatformTenantDetail | null> {
  if (!isHexId(id.toLowerCase())) return null;
  const t = await consoleTenant(id);
  if (!t) return null;
  id = t._id;
  const now = new Date();
  const row: PlatformTenantRow = t;

  const thisWeek = weekStart(now);
  const firstWeek = new Date(thisWeek.getTime() - (ACTIVITY_WEEKS - 1) * 7 * 24 * 60 * 60 * 1000);
  const weekEnd = new Date(thisWeek.getTime() + 7 * 24 * 60 * 60 * 1000);
  const [usage, tickets] = await Promise.all([
    consoleTenantUsage(id, { createdSince: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000), firstWeek, weekEnd }),
    tenantSupportTickets(id, 10),
  ]);
  const { staff, patients, appointments30d, admins, invoices, weekCounts } = usage;
  const appointmentsByWeek = Array.from({ length: ACTIVITY_WEEKS }, (_, i) => {
    const ws = new Date(firstWeek.getTime() + i * 7 * 24 * 60 * 60 * 1000).toISOString();
    return { weekStart: ws, count: weekCounts.get(ws) ?? 0 };
  });
  const completed = (t.subscription?.paymentHistory ?? []).filter((p: any) => (p.status ?? 'completed') === 'completed');
  const revenueBy = new Map<string, number>();
  for (const p of completed) {
    const cur = (p.currency || 'USD').toUpperCase();
    revenueBy.set(cur, (revenueBy.get(cur) ?? 0) + (Number(p.amount) || 0));
  }
  const lastPaid = completed.reduce((m: Date | null, p: any) => (!m || new Date(p.paidAt) > m ? new Date(p.paidAt) : m), null);
  const invoiceByOrder = new Map(invoices.map((inv) => [inv.orderId, inv]));

  return {
    id,
    name: t.name,
    displayName: t.displayName ?? null,
    subdomain: t.subdomain,
    email: t.email ?? null,
    phone: t.phone ?? null,
    status: t.status,
    createdAt: iso(t.createdAt)!,
    lifecycle: lifecycleOf(row, now),
    mrr: monthlyValue(row, now, await getPlanPricing()),
    mrrCurrency: MRR_CURRENCY,
    subscription: {
      plan: t.subscription?.plan || 'trial',
      status: t.subscription?.status || 'active',
      billingCycle: t.subscription?.billingCycle ?? null,
      expiresAt: iso(t.subscription?.expiresAt),
    },
    payments: [...(t.subscription?.paymentHistory ?? [])]
      .sort((a: any, b: any) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime())
      .map((p: any) => ({
        transactionId: p.transactionId,
        amount: p.amount,
        currency: p.currency || 'USD',
        plan: p.plan,
        billingCycle: p.billingCycle,
        status: p.status || 'completed',
        paidAt: iso(p.paidAt)!,
        invoice: (() => {
          const inv = invoiceByOrder.get(p.orderId);
          return inv
            ? { id: inv.id, serialNo: inv.serialNo ?? null, status: inv.status, heldReason: inv.heldReason ?? null, emailedAt: iso(inv.emailedAt) }
            : null;
        })(),
      })),
    usage: { staff, patients, appointments30d, appointmentsByWeek },
    periodProgress: (() => {
      // A paid plan with no payment on record was set by hand: there's no start to measure from.
      const start = isPaidPlan(t.subscription?.plan) ? lastPaid : new Date(t.createdAt);
      const end = t.subscription?.expiresAt ? new Date(t.subscription.expiresAt) : null;
      if (!start || !end || end <= start) return null;
      return Math.min(1, Math.max(0, (now.getTime() - start.getTime()) / (end.getTime() - start.getTime())));
    })(),
    lifetimeRevenue: [...revenueBy.entries()].sort((a, b) => b[1] - a[1]).map(([currency, amount]) => ({ currency, amount: Math.round(amount * 100) / 100 })),
    admins: admins.map((u) => ({ id: u.id, name: u.name, email: u.email, lastLogin: iso(u.lastLogin) })),
    tickets: tickets.map((s) => ({ id: s.id, subject: s.subject, status: s.status ?? 'open', lastActivityAt: iso(s.lastActivityAt ?? s.createdAt)! })),
  };
}

// ── Support queue ─────────────────────────────────────────────────────────────

export type QueueView = 'waiting' | 'open' | 'resolved' | 'all';

export interface SupportQueueRow {
  id: string;
  reference: string;
  subject: string;
  category: SupportCategory;
  status: SupportStatus;
  email: string;
  clinic: { id: string; name: string } | null;
  source: 'clinic' | 'medical-rep' | 'patient';
  replies: number;
  lastReplyBy: SupportReplyAuthor;
  lastActivityAt: string;
  createdAt: string;
}

export const supportReference = (id: string) => `SR-${id.slice(-6).toUpperCase()}`;

function toQueueRow(s: SupportQueueItem, names: Map<string, string>): SupportQueueRow {
  const tid = s.tenantId;
  return {
    id: s.id,
    reference: supportReference(s.id),
    subject: s.subject,
    category: s.category ?? 'general',
    status: s.status ?? 'open',
    // Patient requests from phone-only accounts carry a phone instead of an email.
    email: s.email ?? s.phone ?? '',
    clinic: tid ? { id: tid, name: names.get(tid) ?? 'Unknown clinic' } : null,
    source: s.source ?? 'medical-rep',
    replies: s.replies,
    lastReplyBy: s.lastReplyBy ?? 'requester',
    lastActivityAt: iso(s.lastActivityAt ?? s.createdAt)!,
    createdAt: iso(s.createdAt)!,
  };
}

async function tenantNames(ids: unknown[]): Promise<Map<string, string>> {
  return clinicDisplayNames(ids.filter(Boolean));
}

/** How long the oldest-waiting requests have sat since the requester last wrote. Upper bounds in hours. */
export const WAIT_BUCKETS = [
  { key: 'h4', label: 'Under 4 hours', maxHours: 4 },
  { key: 'd1', label: '4–24 hours', maxHours: 24 },
  { key: 'd3', label: '1–3 days', maxHours: 72 },
  { key: 'old', label: 'Over 3 days', maxHours: Infinity },
] as const;
export const SUPPORT_WEEKS = 12;
/** First replies are measured on requests opened in this many days. */
export const FIRST_REPLY_DAYS = 30;

export interface SupportQueueStats {
  asOf: string;
  /** Waiting-on-us requests per WAIT_BUCKETS entry, same order. */
  waitAges: number[];
  oldestWaiting: { id: string; subject: string; since: string } | null;
  openByCategory: Array<{ category: SupportCategory; count: number }>;
  openBySource: { clinic: number; rep: number; patient: number };
  /** Requests opened per week (Monday starts), oldest first. */
  openedByWeek: Array<{ weekStart: string; count: number }>;
  /** Over requests opened in the last FIRST_REPLY_DAYS days. */
  firstReply: { medianHours: number | null; answered: number; unanswered: number };
}

const HOUR = 60 * 60 * 1000;

async function loadSupportStats(now: Date): Promise<SupportQueueStats> {
  const firstWeek = new Date(weekStart(now).getTime() - (SUPPORT_WEEKS - 1) * 7 * 24 * HOUR);
  const replySince = new Date(now.getTime() - FIRST_REPLY_DAYS * 24 * HOUR);
  const since = firstWeek < replySince ? firstWeek : replySince;
  // The open set stays small; requests overall are a small table.
  const [openDocs, recent] = await Promise.all([openSupportRequestsForStats(), supportFirstReplies(since)]);

  const waitAges = WAIT_BUCKETS.map(() => 0);
  let oldest: (typeof openDocs)[number] | null = null;
  const cats = new Map<SupportCategory, number>();
  const openBySource = { clinic: 0, rep: 0, patient: 0 };
  for (const d of openDocs) {
    const category = d.category ?? 'general';
    cats.set(category, (cats.get(category) ?? 0) + 1);
    if (d.source === 'clinic') openBySource.clinic++;
    else if (d.source === 'patient') openBySource.patient++;
    else openBySource.rep++;
    if (d.lastReplyBy === 'platform') continue;
    const at = new Date(d.lastActivityAt ?? d.createdAt);
    const hours = (now.getTime() - at.getTime()) / HOUR;
    waitAges[WAIT_BUCKETS.findIndex((b) => hours < b.maxHours)]++;
    if (!oldest || at < new Date(oldest.lastActivityAt ?? oldest.createdAt)) oldest = d;
  }

  const weekCounts = new Map<string, number>();
  const replyHours: number[] = [];
  let unanswered = 0;
  for (const r of recent) {
    const created = new Date(r.createdAt);
    if (created >= firstWeek) {
      const ws = weekStart(created).toISOString();
      weekCounts.set(ws, (weekCounts.get(ws) ?? 0) + 1);
    }
    if (created >= replySince) {
      if (r.firstReplyAt) replyHours.push((new Date(r.firstReplyAt).getTime() - created.getTime()) / HOUR);
      else unanswered++;
    }
  }
  replyHours.sort((a, b) => a - b);
  const mid = replyHours.length >> 1;
  const medianHours = !replyHours.length
    ? null
    : replyHours.length % 2
      ? replyHours[mid]
      : (replyHours[mid - 1] + replyHours[mid]) / 2;

  return {
    asOf: now.toISOString(),
    waitAges,
    oldestWaiting: oldest
      ? { id: oldest.id, subject: oldest.subject, since: iso(oldest.lastActivityAt ?? oldest.createdAt)! }
      : null,
    openByCategory: [...cats.entries()].sort((a, b) => b[1] - a[1]).map(([category, count]) => ({ category, count })),
    openBySource,
    openedByWeek: Array.from({ length: SUPPORT_WEEKS }, (_, i) => {
      const ws = new Date(firstWeek.getTime() + i * 7 * 24 * HOUR).toISOString();
      return { weekStart: ws, count: weekCounts.get(ws) ?? 0 };
    }),
    firstReply: { medianHours, answered: replyHours.length, unanswered },
  };
}

export async function loadSupportQueue(opts: { view: QueueView; page?: number; q?: string }) {
  const pageSize = 30;
  const page = Math.max(1, opts.page ?? 1);
  const [{ rows, total }, { open, waiting }, stats] = await Promise.all([
    supportQueuePage({ view: opts.view, q: opts.q, offset: (page - 1) * pageSize, limit: pageSize }),
    supportRequestCounts(),
    loadSupportStats(new Date()),
  ]);
  const names = await tenantNames(rows.map((d) => d.tenantId));
  return { rows: rows.map((d) => toQueueRow(d, names)), total, page, pageSize, counts: { waiting, open }, stats };
}

export interface SupportTicketDetail extends SupportQueueRow {
  thread: Array<{ id: string; authorType: SupportReplyAuthor; authorEmail: string; message: string; createdAt: string }>;
}

export async function loadSupportTicket(id: string, tenantId?: string): Promise<SupportTicketDetail | null> {
  const s = await supportTicket(id, tenantId);
  if (!s) return null;
  const names = await tenantNames([s.tenantId]);
  return {
    ...toQueueRow({ ...s, replies: s.thread.length }, names),
    thread: [
      { id: `${s.id}-0`, authorType: 'requester', authorEmail: s.email ?? s.phone ?? '', message: s.message, createdAt: iso(s.createdAt)! },
      ...s.thread.map((r) => ({
        id: r.id,
        authorType: r.authorType,
        authorEmail: r.authorEmail,
        message: r.message,
        createdAt: iso(r.createdAt)!,
      })),
    ],
  };
}

// ── Rep referrals ─────────────────────────────────────────────────────────────

export const REFERRAL_MONTHS = 12;

export interface ReferralOverview {
  asOf: string;
  currency: string;
  /** Clinics linked to a rep through a referral code. */
  referred: number;
  byLifecycle: Record<TenantLifecycle, number>;
  /** What the referred clinics that pay bring in each month. */
  referredMrr: number;
  /** Referred clinics per month of linking (UTC), the last REFERRAL_MONTHS months, oldest first. */
  byMonth: Array<{ month: string; count: number }>;
  topReps: Array<{ id: string; name: string; company: string | null; clinics: number; paying: number }>;
  recent: Array<{ clinicId: string; clinicName: string; code: string; rep: { id: string; name: string }; at: string; lifecycle: TenantLifecycle }>;
}

export async function loadReferralOverview(): Promise<ReferralOverview> {
  const now = new Date();
  // The partial (referral_rep_id, created_at) index holds exactly these clinics.
  const [rows, pricing] = await Promise.all([referredConsoleTenants(), getPlanPricing()]);

  const byLifecycle: Record<TenantLifecycle, number> = { paying: 0, cancelling: 0, trial: 0, 'trial-ended': 0, lapsed: 0, suspended: 0 };
  const monthKeys: string[] = [];
  for (let i = REFERRAL_MONTHS - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    monthKeys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const monthCounts = new Map<string, number>();
  const reps = new Map<string, { clinics: number; paying: number }>();
  let referredMrr = 0;
  const enriched = rows.map((t) => {
    const row: PlatformTenantRow = t;
    const life = lifecycleOf(row, now);
    byLifecycle[life]++;
    if (life === 'paying' || life === 'cancelling') referredMrr += monthlyValue(row, now, pricing);
    const at = new Date(t.referral?.at ?? t.createdAt);
    const key = at.toISOString().slice(0, 7);
    monthCounts.set(key, (monthCounts.get(key) ?? 0) + 1);
    const rid = t.referral!.repId;
    const r = reps.get(rid) ?? { clinics: 0, paying: 0 };
    r.clinics++;
    if (life === 'paying' || life === 'cancelling') r.paying++;
    reps.set(rid, r);
    return { t, life, at };
  });

  const recent = enriched.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 8);
  const top = [...reps.entries()].sort((a, b) => b[1].clinics - a[1].clinics || b[1].paying - a[1].paying).slice(0, 6);
  const repIds = [...new Set([...top.map(([id]) => id), ...recent.map((e) => e.t.referral!.repId)])];
  const repById = await repNamesById(repIds);
  const repName = (id: string) => {
    const r = repById.get(id);
    return r ? `${r.firstName ?? ''} ${r.lastName ?? ''}`.trim() || 'Unnamed rep' : 'Removed rep';
  };

  return {
    asOf: now.toISOString(),
    currency: MRR_CURRENCY,
    referred: rows.length,
    byLifecycle,
    referredMrr,
    byMonth: monthKeys.map((month) => ({ month, count: monthCounts.get(month) ?? 0 })),
    topReps: top.map(([id, v]) => ({ id, name: repName(id), company: repById.get(id)?.company || null, ...v })),
    recent: recent.map(({ t, life, at }) => ({
      clinicId: t._id,
      clinicName: t.displayName || t.name,
      code: t.referral!.code,
      rep: { id: t.referral!.repId, name: repName(t.referral!.repId) },
      at: at.toISOString(),
      lifecycle: life,
    })),
  };
}

// ── Announcements (Notify) ────────────────────────────────────────────────────

export interface AnnouncementRow {
  id: string;
  title: string;
  message: string;
  priority: 'normal' | 'high' | 'urgent';
  audience: 'admins' | 'all-staff';
  /** Named clinics, or empty for every active clinic. */
  clinicNames: string[];
  actionUrl: string | null;
  sentByEmail: string;
  clinics: number;
  recipients: number;
  /** Recipients who opened it; null for notices sent before reads were tracked. */
  read: number | null;
  createdAt: string;
}

export const ANNOUNCEMENT_WINDOW_DAYS = 30;

export async function loadAnnouncements(limit = 30): Promise<{
  rows: AnnouncementRow[];
  window: { sent: number; reached: number; read: number; tracked: number };
}> {
  const since = new Date(Date.now() - ANNOUNCEMENT_WINDOW_DAYS * 86_400_000);
  const [docs, win] = await Promise.all([recentAnnouncements(limit), announcementWindow(since)]);
  const windowIds = win.ids;
  const ids = [...new Set([...docs.map((d) => d.id), ...windowIds])];
  const [readById, names] = await Promise.all([announcementReadCounts(ids), tenantNames(docs.flatMap((d) => d.tenantIds))]);

  let windowRead = 0;
  let windowTracked = 0;
  for (const id of windowIds) {
    const r = readById.get(id);
    if (r) {
      windowRead += r.read;
      windowTracked += r.total;
    }
  }

  return {
    rows: docs.map((d) => {
      const r = readById.get(d.id);
      return {
        id: d.id,
        title: d.title,
        message: d.message,
        priority: d.priority ?? 'normal',
        audience: d.audience,
        clinicNames: d.tenantIds.map((id) => names.get(id) ?? 'a removed clinic'),
        actionUrl: d.actionUrl ?? null,
        sentByEmail: d.sentByEmail,
        clinics: d.clinics ?? 0,
        recipients: d.recipients ?? 0,
        read: r ? r.read : null,
        createdAt: iso(d.createdAt)!,
      };
    }),
    window: { sent: win.sent, reached: win.reached, read: windowRead, tracked: windowTracked },
  };
}
