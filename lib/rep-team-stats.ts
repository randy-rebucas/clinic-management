import { memberVisitStats } from '@/lib/data/rep-field';
import { localNow, parseVisitDay } from '@/lib/rep-visit-rules';

/** The rep app's calendar: visit days are clinic days, and the clinics are in the Philippines. */
const REP_TIME_ZONE = 'Asia/Manila';

export type MemberStats = { visitsThisMonth: number; completedThisMonth: number; upcoming: number; pendingRequests: number; lastVisitAt: Date | null };

/**
 * Each member's counts for the manager, defined exactly as the member's own Home
 * (dashboard route) defines them, so a manager's row matches their Home:
 * "today" and "this month" are Manila days (visits are stored at UTC midnight of their day),
 * and a request only counts as waiting from today on (an older one the clinic never answered
 * isn't waiting on anything any more).
 */
export async function memberStats(userIds: unknown[], now = new Date()): Promise<Map<string, MemberStats>> {
  const today = parseVisitDay(localNow(REP_TIME_ZONE, now).day)!;
  const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const nextMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));
  const rows = await memberVisitStats(userIds.map(String), { today, monthStart, nextMonth });
  return new Map(rows.map(({ userId, ...stats }) => [userId, stats]));
}
