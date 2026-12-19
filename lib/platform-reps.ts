import 'server-only';
import { isHexId } from '@/lib/db/ids';
import { getRepRow, platformRepExtras, platformRepFigures, platformRepPage } from '@/lib/data/reps';
import { getPlatformFees } from '@/lib/platform-config';

/** Loaders for the platform console's Medical reps pages. Every value returned is plain JSON. */

export type RepState = 'active' | 'awaiting' | 'inactive' | 'on-leave';
export const REP_STATES: RepState[] = ['active', 'awaiting', 'inactive', 'on-leave'];
export const REP_STATE_LABEL: Record<RepState, string> = {
  active: 'Active',
  awaiting: 'Awaiting activation',
  inactive: 'Inactive',
  'on-leave': 'On leave',
};

function stateOf(r: { isActivated?: boolean | null; status?: string | null }): RepState {
  if (!r.isActivated) return 'awaiting';
  return r.status === 'inactive' ? 'inactive' : r.status === 'on-leave' ? 'on-leave' : 'active';
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export const REP_MONTHS = 6;

/** YYYY-MM keys for the last `n` months, oldest first, and the UTC start of the first. */
function lastMonths(now: Date, n: number): { keys: string[]; from: Date } {
  const keys: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return { keys, from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (n - 1), 1)) };
}
const nameOf = (r: { firstName?: string | null; lastName?: string | null }) => `${r.firstName ?? ''} ${r.lastName ?? ''}`.trim() || '—';

/** How the rep may book clinic visits: free for everyone, their own plan, their team's, or none. */
export type BookingPlan =
  | { kind: 'free' }
  | { kind: 'own'; until: string }
  | { kind: 'team'; team: string; until: string }
  | { kind: 'none'; endedOn: string | null };

function bookingPlan(
  r: { subscriptionExpiresAt: Date | null },
  team: { name: string; seats: number | null; expiresAt: Date | null } | null | undefined,
  free: boolean,
  now: Date
): BookingPlan {
  if (free) return { kind: 'free' };
  const own = r.subscriptionExpiresAt;
  if (own && new Date(own) > now) return { kind: 'own', until: iso(own)! };
  const teamEnds = team?.expiresAt;
  if (team && teamEnds && new Date(teamEnds) > now && (team.seats ?? 0) > 0) {
    return { kind: 'team', team: team.name, until: iso(teamEnds)! };
  }
  return { kind: 'none', endedOn: iso(own) };
}

export interface PlatformRepRow {
  id: string;
  name: string;
  email: string;
  company: string;
  territory: string | null;
  state: RepState;
  plan: BookingPlan;
  clinics: number;
  referred: number;
  sponsoring: number;
  visits: { total: number; completed: number };
  lastLogin: string | null;
  createdAt: string;
}

export interface PlatformRepList {
  rows: PlatformRepRow[];
  total: number;
  page: number;
  pageSize: number;
  counts: Record<RepState | 'all', number>;
  /** Reps registered per month, last REP_MONTHS months, oldest first (ignores search and state). */
  signupsByMonth: Array<{ month: string; count: number }>;
}

export type RepSort = 'newest' | 'oldest' | 'name';
export const REP_SORTS: RepSort[] = ['newest', 'oldest', 'name'];

export async function loadPlatformReps(opts: { q?: string; state?: RepState | ''; page?: number; sort?: RepSort }): Promise<PlatformRepList> {
  const now = new Date();
  const pageSize = 25;
  const page = Math.max(1, opts.page ?? 1);
  const months = lastMonths(now, REP_MONTHS);

  const [list, fees] = await Promise.all([
    platformRepPage({ q: opts.q, state: opts.state, page, pageSize, sort: opts.sort ?? 'newest', since: months.from }, REP_STATES),
    getPlatformFees(),
  ]);
  // Visits counted from the records: the stored performanceMetrics counters only move when a
  // clinic closes a visit, so they miss older and imported ones. Older visits carry only userId.
  const figures = await platformRepFigures(list.rows);
  const free = fees.medrepMonthlyFee === 0;

  const counts = { all: list.counts.reduce((a, b) => a + b, 0) } as PlatformRepList['counts'];
  REP_STATES.forEach((s, i) => (counts[s] = list.counts[i]));

  return {
    total: list.total,
    page,
    pageSize,
    counts,
    signupsByMonth: months.keys.map((month) => ({ month, count: list.signups.get(month) ?? 0 })),
    rows: list.rows.map((r) => ({
      id: r.id,
      name: nameOf(r),
      email: r.email,
      company: r.company || '—',
      territory: r.territory || null,
      state: stateOf(r),
      plan: bookingPlan(r, r.teamId ? figures.teams.get(r.teamId) : undefined, free, now),
      clinics: figures.clinics.get(r.id) ?? 0,
      referred: figures.referred.get(r.id) ?? 0,
      sponsoring: figures.sponsoring.get(r.id) ?? 0,
      visits: figures.visits.get(r.id) ?? { total: 0, completed: 0 },
      lastLogin: iso((r.userId ? figures.logins.get(r.userId) : undefined) ?? r.lastLogin),
      createdAt: iso(r.createdAt)!,
    })),
  };
}

export interface PlatformRepDetail {
  id: string;
  name: string;
  title: string | null;
  email: string;
  phone: string | null;
  company: string;
  territory: string | null;
  products: string[];
  bio: string | null;
  state: RepState;
  createdAt: string;
  lastLogin: string | null;
  hasLogin: boolean;
  activation: { paid: boolean; date: string | null; amount: number | null; method: string | null; reference: string | null; status: string };
  plan: BookingPlan;
  payments: { amount: number; cycle: string; paidAt: string }[];
  team: { name: string; seats: number; until: string | null } | null;
  visits: { total: number; completed: number; cancelled: number };
  /** From the visit records themselves: every visit by status, and visits per month by the date they're for. */
  visitLog: {
    byStatus: Partial<Record<VisitStatus, number>>;
    byMonth: Array<{ month: string; completed: number; other: number }>;
  };
  clinics: { id: string; name: string; subdomain: string; referredByThisRep: boolean }[];
  sponsorships: { id: string; clinicId: string; clinic: string; status: string; paidThrough: string | null; payments: number; createdAt: string }[];
  codes: { code: string; source: 'rep' | 'platform'; status: string; uses: number; maxUses: number | null }[];
}

export type VisitStatus = 'requested' | 'scheduled' | 'declined' | 'completed' | 'cancelled' | 'no-show';

export async function loadPlatformRep(id: string): Promise<PlatformRepDetail | null> {
  if (!isHexId(id)) return null;
  const r = await getRepRow(id);
  if (!r) return null;
  const now = new Date();
  const months = lastMonths(now, REP_MONTHS);
  const [x, fees] = await Promise.all([platformRepExtras(r, months.from), getPlatformFees()]);

  const monthAgg = new Map<string, { completed: number; other: number }>(months.keys.map((k) => [k, { completed: 0, other: 0 }]));
  for (const m of x.byMonth) {
    const slot = monthAgg.get(m.month);
    if (slot) slot[m.done ? 'completed' : 'other'] += m.n;
  }

  return {
    id: r.id,
    name: nameOf(r),
    title: r.title || null,
    email: r.email,
    phone: r.phone || null,
    company: r.company || '—',
    territory: r.territory || null,
    products: r.products ?? [],
    bio: r.bio || null,
    state: stateOf(r),
    createdAt: iso(r.createdAt)!,
    lastLogin: iso(x.lastLogin ?? r.lastLogin),
    hasLogin: !!r.userId,
    activation: {
      paid: r.paymentStatus === 'completed',
      date: iso(r.activationDate ?? r.paymentDate),
      amount: r.paymentAmount ?? null,
      method: r.paymentMethod || null,
      reference: r.paymentReference || null,
      status: r.paymentStatus || 'pending',
    },
    plan: bookingPlan(r, x.team, fees.medrepMonthlyFee === 0, now),
    payments: x.payments
      .slice()
      .sort((a, b) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime())
      .map((p) => ({ amount: p.amount, cycle: p.billingCycle, paidAt: iso(p.paidAt)! })),
    team: x.team ? { name: x.team.name, seats: x.team.seats ?? 0, until: iso(x.team.expiresAt) } : null,
    visits: {
      total: r.performanceTotalVisits ?? 0,
      completed: r.performanceCompletedVisits ?? 0,
      cancelled: r.performanceCancelledVisits ?? 0,
    },
    visitLog: {
      byStatus: Object.fromEntries(x.byStatus.map((s) => [s.status, s.n])),
      byMonth: months.keys.map((month) => ({ month, ...monthAgg.get(month)! })),
    },
    clinics: x.clinics.map((t) => ({
      id: t.id,
      name: t.displayName || t.name,
      subdomain: t.subdomain,
      referredByThisRep: t.referralRepId === r.id,
    })),
    sponsorships: x.sponsorships.map((s) => ({
      id: s.id,
      clinicId: s.tenantId,
      clinic: s.clinic ?? 'Removed clinic',
      status: s.status,
      paidThrough: iso(s.paidThrough),
      payments: Number(s.payments),
      createdAt: iso(s.createdAt)!,
    })),
    codes: x.codes.map((c) => ({ code: c.code, source: c.source, status: c.status, uses: c.uses, maxUses: c.maxUses ?? null })),
  };
}
