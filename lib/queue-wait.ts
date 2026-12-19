import 'server-only';
import { consultAverages, listQueue, saveWaitEstimates } from '@/lib/data/queue';
import { getSettings } from '@/lib/settings';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeInTz } from '@/lib/tz';

/** Upper bound on live entries read per refresh (one clinic's day). */
const MAX_SCAN = 300;

interface LineEntry {
  status: string;
  doctor?: { _id?: unknown } | null;
}

export interface WaitEstimate {
  position: number;
  estimatedWaitTime: number;
  consultMinutes: number;
}

const lineKey = (e: LineEntry) => String(e.doctor?._id ?? 'none');

/** Each doctor's average consultation today, once they have seen at least two patients. */
export async function consultMinutesByDoctor(tenantId: string, todayStart: Date): Promise<Map<string, number>> {
  const consults = await consultAverages(String(tenantId), todayStart);
  return new Map(consults.filter((c) => c.n >= 2).map((c) => [c.doctor, Math.max(5, c.avg)]));
}

/**
 * Each doctor runs their own line (unassigned patients share one). Position counts the waiting
 * patients ahead in that line; the estimate uses the doctor's average consultation today, else
 * the clinic's default appointment length. Expects entries in call order.
 */
export function estimateWaits<T extends LineEntry>(entries: T[], avgByDoctor: Map<string, number>, fallbackMinutes: number): Map<T, WaitEstimate> {
  const busy = new Set(entries.filter((e) => e.status === 'in-progress').map(lineKey));
  const seen = new Map<string, number>();
  const estimates = new Map<T, WaitEstimate>();
  for (const entry of entries) {
    if (entry.status !== 'waiting') continue;
    const key = lineKey(entry);
    const ahead = seen.get(key) ?? 0;
    seen.set(key, ahead + 1);
    const avg = avgByDoctor.get(key) ?? fallbackMinutes;
    const minutes = ahead * avg + (busy.has(key) ? avg / 2 : 0);
    estimates.set(entry, { position: ahead + 1, estimatedWaitTime: Math.round(minutes / 5) * 5, consultMinutes: Math.round(avg) });
  }
  return estimates;
}

/**
 * Saves each waiting patient's estimate for the patient app and SMS, which read it from the entry.
 * The staff page and TV work theirs out on load. Run after any change to the line, and safe to
 * repeat: only values that moved are written. Never throws.
 */
export async function refreshQueueWaits(tenantId: string): Promise<void> {
  try {
    const tid = String(tenantId);
    const [rows, settings, timeZone] = await Promise.all([
      listQueue(tid, { statuses: ['waiting', 'in-progress', 'away'], limit: MAX_SCAN }),
      getSettings(tid),
      getTenantTimezone(tid),
    ]);
    // lineKey reads doctor._id, as on a populated entry.
    const entries = rows.map((r) => ({ id: r.id, status: r.status, doctor: r.doctorId ? { _id: r.doctorId } : null, estimatedWaitTime: r.estimatedWaitTime }));
    const { start: todayStart } = dayRangeInTz(new Date(), timeZone);
    const estimates = estimateWaits(entries, await consultMinutesByDoctor(tid, todayStart), settings?.appointmentSettings?.defaultDuration || 15);

    const writes = entries.flatMap((entry): { id: string; minutes: number | null }[] => {
      // Out of the line, so no estimate to show; they get a fresh one when they come back.
      if (entry.status === 'away') return entry.estimatedWaitTime != null ? [{ id: entry.id, minutes: null }] : [];
      const minutes = estimates.get(entry)?.estimatedWaitTime;
      if (minutes === undefined || minutes === entry.estimatedWaitTime) return [];
      return [{ id: entry.id, minutes }];
    });
    await saveWaitEstimates(tid, writes);
  } catch (error) {
    console.error('[queue-wait] Error refreshing wait estimates:', error);
  }
}
