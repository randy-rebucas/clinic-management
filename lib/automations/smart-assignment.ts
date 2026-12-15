// Smart Appointment Assignment Automation
// Auto-assigns doctors based on workload, specialization, availability, and patient preferences

import { getSettings } from '@/lib/settings';
import { combineDateAndTimeInTz, dayRangeInTz } from '@/lib/tz';
import { getAppointmentAnyClinic, getAppointmentRow } from '@/lib/data/appointments';
import {
  assignIfUnassigned,
  assignableDoctors,
  closedVisitsWithProviders,
  dayBookingsOf,
  unassignedUpcoming,
  type AssignableDoctor,
  type DayBooking,
} from '@/lib/data/assignment';
import { forEachTenant, automationEnabled, getTenantTimezone, errorMessage, type AutomationTenant } from './shared';
import { type IdLike } from '@/lib/db/ids';

export interface SmartAssignmentOptions {
  appointmentId?: string | IdLike;
  patientId?: string | IdLike;
  appointmentDate?: Date;
  appointmentTime?: string;
  reason?: string;
  preferredDoctorId?: string | IdLike;
  specialization?: string;
  tenantId?: string | IdLike;
}

export interface DoctorScore {
  doctorId: string;
  doctor: AssignableDoctor;
  score: number;
  reasons: string[];
}

const MAX_DOCTORS = 100;
const BATCH_SIZE = 50;

/**
 * Calculate doctor workload score (lower is better) from that day's active bookings of the
 * doctor (as doctor, or by the doctor's id as provider, as the Mongo query matched).
 */
function calculateWorkloadScore(
  bookings: DayBooking[],
  appointmentStart: Date,
  duration: number,
  tz: string
): { workload: number; reasons: string[] } {
  const reasons: string[] = [];
  const appointmentEnd = new Date(appointmentStart.getTime() + duration * 60 * 1000);
  const dayCount = bookings.length;

  let overlappingCount = 0;
  for (const apt of bookings) {
    let aptStart: Date;
    if (apt.scheduledAt) {
      aptStart = new Date(apt.scheduledAt);
    } else if (apt.appointmentDate && apt.appointmentTime) {
      aptStart = combineDateAndTimeInTz(apt.appointmentDate, apt.appointmentTime, tz);
    } else {
      continue;
    }
    const aptEnd = new Date(aptStart.getTime() + (apt.duration || 30) * 60 * 1000);
    if (appointmentStart < aptEnd && aptStart < appointmentEnd) {
      overlappingCount++;
    }
  }

  let workload = dayCount * 0.5;
  if (dayCount > 10) {
    workload += (dayCount - 10) * 0.5;
    reasons.push(`High daily appointment count: ${dayCount}`);
  }
  if (overlappingCount > 0) {
    workload += overlappingCount * 20;
    reasons.push(`${overlappingCount} overlapping appointment(s)`);
  }

  return { workload, reasons };
}

/**
 * Score doctors for appointment assignment
 */
async function scoreDoctors(options: SmartAssignmentOptions & { tenantId: string }, tz: string): Promise<DoctorScore[]> {
  const doctors = await assignableDoctors(options.tenantId, MAX_DOCTORS);
  if (!doctors.length) return [];

  const wanted = options.specialization ? String(options.specialization).toLowerCase() : null;

  // That day's bookings of every doctor, in one query.
  let appointmentStart: Date | null = null;
  const bookingsOf = new Map<string, DayBooking[]>();
  if (options.appointmentDate && options.appointmentTime) {
    appointmentStart = combineDateAndTimeInTz(options.appointmentDate, options.appointmentTime, tz);
    const { start: dayStart, end: dayEnd } = dayRangeInTz(appointmentStart, tz);
    const ids = doctors.map((d) => d._id);
    const bookings = await dayBookingsOf(options.tenantId, ids, dayStart, dayEnd);
    for (const id of ids) bookingsOf.set(id, bookings.filter((b) => b.doctorId === id || b.providerId === id));
  }

  // Continuity of care: visits reference the doctor's User account.
  const visitsWith = options.patientId
    ? await closedVisitsWithProviders(
        options.tenantId,
        String(options.patientId),
        doctors.map((d) => d.userId).filter((v): v is string => !!v)
      )
    : new Map<string, number>();

  const scores: DoctorScore[] = [];
  for (const doctor of doctors) {
    let score = 100;
    const reasons: string[] = [];

    if (options.preferredDoctorId && doctor._id === String(options.preferredDoctorId).toLowerCase()) {
      score += 50;
      reasons.push('Preferred doctor');
    }

    if (wanted) {
      const specName = String(doctor.specializationName || '').toLowerCase();
      if (specName && specName.includes(wanted)) {
        score += 30;
        reasons.push(`Specialization match: ${options.specialization}`);
      } else {
        score -= 20;
        reasons.push('No specialization match');
      }
    }

    if (appointmentStart) {
      const workloadResult = calculateWorkloadScore(bookingsOf.get(doctor._id) ?? [], appointmentStart, 30, tz);
      score -= workloadResult.workload;
      reasons.push(...workloadResult.reasons);
    }

    const recentVisits = doctor.userId ? visitsWith.get(doctor.userId) ?? 0 : 0;
    if (recentVisits > 0) {
      score += 20;
      reasons.push(`Has ${recentVisits} previous visit(s) with patient`);
    }

    scores.push({ doctorId: doctor._id, doctor, score: Math.max(0, score), reasons });
  }

  return scores.sort((a, b) => b.score - a.score);
}

/**
 * Assign doctor to appointment using smart assignment
 */
export async function assignDoctorToAppointment(
  options: SmartAssignmentOptions
): Promise<{
  success: boolean;
  assigned?: boolean;
  doctorId?: string;
  doctor?: AssignableDoctor;
  score?: number;
  error?: string;
}> {
  try {
    if (!options.appointmentId) {
      return { success: false, error: 'Appointment ID is required' };
    }

    const appointmentId = String(options.appointmentId);
    const appointment = options.tenantId
      ? await getAppointmentRow(String(options.tenantId), appointmentId)
      : await getAppointmentAnyClinic(appointmentId);
    if (!appointment || !appointment.tenantId) {
      return { success: false, error: 'Appointment not found' };
    }
    const tenantId = appointment.tenantId;

    const settings = await getSettings(tenantId);
    if (!automationEnabled(settings, 'autoSmartAssignment')) {
      return { success: false, error: 'Smart assignment is disabled' };
    }

    if (appointment.doctorId || appointment.providerId) {
      return { success: true, assigned: false, error: 'Appointment already has a doctor assigned' };
    }

    const tz = await getTenantTimezone(tenantId);
    const scoringOptions = {
      ...options,
      tenantId,
      patientId: appointment.patientId,
      appointmentDate: appointment.appointmentDate || appointment.scheduledAt || options.appointmentDate,
      appointmentTime: appointment.appointmentTime || options.appointmentTime || '09:00',
      reason: appointment.reason || options.reason,
    };

    const scores = await scoreDoctors(scoringOptions, tz);
    if (scores.length === 0) {
      return { success: false, error: 'No available doctors found' };
    }

    const topDoctor = scores[0];
    // Only fill the slot if it is still unassigned (a user may have assigned it meanwhile).
    const assigned = await assignIfUnassigned(tenantId, appointment.id, topDoctor.doctorId, topDoctor.doctor.userId);

    return {
      success: true,
      assigned,
      doctorId: topDoctor.doctorId,
      doctor: topDoctor.doctor,
      score: topDoctor.score,
    };
  } catch (error: any) {
    console.error('Error in smart appointment assignment:', error);
    return {
      success: false,
      error: 'Failed to assign doctor',
    };
  }
}

type UnassignedResult = {
  success: boolean;
  processed: number;
  assigned: number;
  errors: number;
  results: Array<{ appointmentId: string; success: boolean; doctorId?: string; error?: string }>;
};

async function processTenant(tenant: AutomationTenant): Promise<UnassignedResult> {
  const out: UnassignedResult = { success: true, processed: 0, assigned: 0, errors: 0, results: [] };

  const settings = await getSettings(tenant.tenantId);
  if (!automationEnabled(settings, 'autoSmartAssignment')) return out;

  const { start: todayStart } = dayRangeInTz(new Date(), tenant.timezone);
  const unassigned = await unassignedUpcoming(tenant.tenantId, todayStart, BATCH_SIZE);

  for (const appointmentId of unassigned) {
    out.processed++;
    try {
      const result = await assignDoctorToAppointment({ appointmentId, tenantId: tenant.tenantId });
      out.results.push({
        appointmentId,
        success: result.success,
        doctorId: result.doctorId,
        error: result.error,
      });
      if (result.success && result.assigned) out.assigned++;
      else if (!result.success) out.errors++;
    } catch (error) {
      out.errors++;
      out.results.push({ appointmentId, success: false, error: errorMessage(error) });
    }
  }

  return out;
}

/**
 * Process unassigned upcoming appointments and assign doctors.
 * Without a tenantId every active tenant is processed.
 */
export async function processUnassignedAppointments(tenantId?: string | IdLike): Promise<UnassignedResult> {
  try {
    const runs = await forEachTenant(tenantId, processTenant, { setting: 'autoSmartAssignment' });
    const total: UnassignedResult = { success: runs.every((r) => r.success), processed: 0, assigned: 0, errors: 0, results: [] };
    for (const run of runs) {
      if (!run.result) {
        total.errors++;
        continue;
      }
      total.processed += run.result.processed;
      total.assigned += run.result.assigned;
      total.errors += run.result.errors;
      total.results.push(...run.result.results);
    }
    return total;
  } catch (error: any) {
    console.error('Error processing unassigned appointments:', error);
    return {
      success: false,
      processed: 0,
      assigned: 0,
      errors: 1,
      results: [],
    };
  }
}
