import 'server-only';
import { countWaitingAhead } from '@/lib/data/queue';

/**
 * A patient's place in line, counted the way the staff queue screen counts it
 * (app/api/queue/route.ts): each doctor runs their own line, unassigned patients share one,
 * and position = waiting patients ahead in that line + 1.
 */

type LineEntry = { doctor?: unknown; priority?: number | null; queuedAt: Date | string };

const doctorIdOf = (doctor: unknown): string | null =>
  doctor ? String(typeof doctor === 'object' && '_id' in (doctor as object) ? (doctor as { _id: unknown })._id : doctor) : null;

/** 1 = next in line. Only meaningful for an entry that is still waiting. */
export async function queuePosition(tenantId: string, entry: LineEntry): Promise<number> {
  const ahead = await countWaitingAhead(String(tenantId), { doctor: doctorIdOf(entry.doctor), priority: entry.priority, queuedAt: entry.queuedAt });
  return ahead + 1;
}

/** "next", "2nd", "3rd", "4th", … for notification copy. */
export function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}
