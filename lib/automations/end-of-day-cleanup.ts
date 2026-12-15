// End-of-Day Cleanup Automation
// Closes queue entries and unattended appointments at the end of each clinic day.
// Unattended appointments become 'no-show' (or 'completed' when the patient was
// actually seen); appointments later than "now" are never touched.

import { ACTIVE_STATUSES, openAppointmentsInRange, setAppointmentStatusIf } from '@/lib/data/appointments';
import { appointmentServedInQueue, closeQueueDay } from '@/lib/data/queue';
import { hadVisitBetween } from '@/lib/data/visits';
import { appointmentStatusWebhook } from '@/lib/webhook-model-hooks';
import { dayRangeInTz, dayRangeOffsetInTz, combineDateAndTimeInTz } from '@/lib/tz';
import { forEachTenant, errorMessage, type AutomationTenant } from './shared';
import { type IdLike } from '@/lib/db/ids';

export interface EndOfDayCleanupResult {
  queues: {
    matched: number;
    updated: number;
    statuses: string[];
  };
  appointments: {
    matched: number;
    updated: number;
    statuses: string[];
  };
  errors: string[];
  ranAt: Date;
}

export interface EndOfDayCleanupOptions {
  /** Scope cleanup to a specific tenant. Omit to run across all active tenants. */
  tenantId?: IdLike | string;
  /**
   * Clinic-local day to clean up. Defaults to yesterday + today (so a missed run catches up).
   */
  targetDate?: Date;
  /** Status for queue entries still waiting at close (in-progress and at-lab entries become 'completed', not-here ones 'no-show'). */
  queueCompletionStatus?: 'completed' | 'cancelled';
  /** Status for unattended appointments; defaults to 'no-show'. */
  appointmentCompletionStatus?: 'no-show' | 'cancelled' | 'completed';
}

const OPEN_APPOINTMENT_STATUSES: string[] = ACTIVE_STATUSES;
const MAX_APPOINTMENTS = 2000;

async function cleanupTenant(
  tenant: AutomationTenant,
  options: EndOfDayCleanupOptions
): Promise<EndOfDayCleanupResult> {
  const result: EndOfDayCleanupResult = {
    queues: { matched: 0, updated: 0, statuses: ['waiting', 'in-progress', 'away'] },
    appointments: { matched: 0, updated: 0, statuses: OPEN_APPOINTMENT_STATUSES },
    errors: [],
    ranAt: new Date(),
  };

  const now = new Date();
  const tz = tenant.timezone;
  const tenantId = tenant.tenantId;

  let rangeStart: Date;
  let rangeEnd: Date;
  if (options.targetDate) {
    ({ start: rangeStart, end: rangeEnd } = dayRangeInTz(options.targetDate, tz));
  } else {
    rangeStart = dayRangeOffsetInTz(-1, now, tz).start;
    rangeEnd = dayRangeInTz(now, tz).end;
  }
  if (rangeEnd > now) rangeEnd = now;

  // 1. Queue entries
  try {
    const waitingStatus = options.queueCompletionStatus === 'completed' ? 'completed' : 'cancelled';
    const counts = await closeQueueDay(tenantId, { start: rangeStart, end: rangeEnd }, waitingStatus, now);
    result.queues.matched = counts.reduce((sum, n) => sum + n, 0);
    result.queues.updated = result.queues.matched;
  } catch (err: unknown) {
    const msg = errorMessage(err);
    console.error('[EndOfDayCleanup] Queue cleanup error:', msg);
    result.errors.push(`Queue cleanup: ${msg}`);
  }

  // 2. Appointments whose time has passed and were never closed
  try {
    const unattendedStatus = options.appointmentCompletionStatus ?? 'no-show';
    const appointments = await openAppointmentsInRange(tenantId, { start: rangeStart, end: rangeEnd }, ACTIVE_STATUSES, MAX_APPOINTMENTS);

    for (const appt of appointments) {
      try {
        const startsAt: Date = appt.scheduledAt
          ? new Date(appt.scheduledAt)
          : combineDateAndTimeInTz(appt.appointmentDate!, appt.appointmentTime || '23:59', tz);
        const endsAt = new Date(startsAt.getTime() + (appt.duration || 30) * 60 * 1000);
        if (endsAt > now) continue;
        result.appointments.matched++;

        const { start, end } = dayRangeInTz(startsAt, tz);
        const [servedInQueue, visit] = await Promise.all([
          appointmentServedInQueue(tenantId, appt.id),
          hadVisitBetween(tenantId, appt.patientId, start, end),
        ]);
        const status = servedInQueue || visit ? 'completed' : unattendedStatus;

        const previous = await setAppointmentStatusIf(tenantId, appt.id, ACTIVE_STATUSES, status);
        if (previous) {
          result.appointments.updated += 1;
          appointmentStatusWebhook([{ id: appt.id, previous }]);
        }
      } catch (err) {
        result.errors.push(`Appointment ${appt.id}: ${errorMessage(err)}`);
      }
    }
  } catch (err: unknown) {
    const msg = errorMessage(err);
    console.error('[EndOfDayCleanup] Appointment cleanup error:', msg);
    result.errors.push(`Appointment cleanup: ${msg}`);
  }

  return result;
}

/**
 * End-of-day cleanup – closes open queue entries and unattended appointments.
 */
export async function runEndOfDayCleanup(
  options: EndOfDayCleanupOptions = {}
): Promise<EndOfDayCleanupResult> {
  const total: EndOfDayCleanupResult = {
    queues: { matched: 0, updated: 0, statuses: ['waiting', 'in-progress', 'away'] },
    appointments: { matched: 0, updated: 0, statuses: OPEN_APPOINTMENT_STATUSES },
    errors: [],
    ranAt: new Date(),
  };

  const runs = await forEachTenant(options.tenantId, (t) => cleanupTenant(t, options));
  for (const run of runs) {
    if (!run.result) {
      total.errors.push(`Tenant ${run.tenantId}: ${run.error}`);
      continue;
    }
    total.queues.matched += run.result.queues.matched;
    total.queues.updated += run.result.queues.updated;
    total.appointments.matched += run.result.appointments.matched;
    total.appointments.updated += run.result.appointments.updated;
    total.errors.push(...run.result.errors.map((e) => `Tenant ${run.tenantId}: ${e}`));
  }
  return total;
}
