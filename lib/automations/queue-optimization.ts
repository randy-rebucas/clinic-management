/**
 * Appointment Queue Optimization
 * Optimizes patient queue assignment and scheduling
 */

import { appointmentsSince, bookedDoctors } from '@/lib/data/appointments';
import { listDoctorSummaries } from '@/lib/data/doctors';
import { listQueue, reassignWaitingDoctor, setQueueRoom } from '@/lib/data/queue';
import { listRooms } from '@/lib/data/rooms';
import { isHexId } from '@/lib/db/ids';
import { getSettings } from '@/lib/settings';
import logger from '@/lib/logger';

export interface QueueOptimizationResult {
  optimized: boolean;
  changes: Array<{
    queueId: string;
    action: 'reassigned' | 'prioritized' | 'merged' | 'split';
    reason: string;
    oldValue?: any;
    newValue?: any;
  }>;
  metrics: {
    averageWaitTime: number;
    totalPatients: number;
    doctorsAvailable: number;
    roomsAvailable: number;
  };
}

function doctorLabel(d: { id: string; firstName?: string; lastName?: string } | undefined): string {
  if (!d) return '';
  return [d.firstName, d.lastName].filter(Boolean).join(' ') || d.id;
}

const validTenant = (tenantId: unknown): tenantId is string => typeof tenantId === 'string' && isHexId(tenantId.toLowerCase());

/**
 * Optimize queue assignment based on various factors.
 *
 * A waiting patient is moved only when their doctor is busy (has someone in progress)
 * AND another active doctor is free (nobody in progress) with a strictly shorter
 * waiting list. Patients who booked a specific doctor are never moved.
 */
export async function optimizeQueue(tenantId: string): Promise<QueueOptimizationResult> {
  const emptyResult: QueueOptimizationResult = {
    optimized: false,
    changes: [],
    metrics: { averageWaitTime: 0, totalPatients: 0, doctorsAvailable: 0, roomsAvailable: 0 },
  };

  if (!validTenant(tenantId)) {
    logger.error('optimizeQueue called with invalid tenantId', new Error('Invalid tenantId'), { tenantId: String(tenantId) });
    return emptyResult;
  }

  try {
    const tid = tenantId.toLowerCase();
    const settings = await getSettings(tid);
    if (!settings?.automationSettings?.autoQueueOptimization) {
      return emptyResult;
    }

    const [entries, allDoctors] = await Promise.all([
      listQueue(tid, { statuses: ['waiting', 'in-progress'], order: 'joined', limit: 500 }),
      listDoctorSummaries(tid),
    ]);
    const booked = await bookedDoctors(tid, entries.map((e) => e.appointmentId));
    const doctorById = new Map(allDoctors.map((d) => [d.id, d]));
    const doctors = allDoctors.filter((d) => d.status === 'active');

    // Open rooms ("occupied" was once set by hand and means open) nobody is being seen in now.
    // Rooms are given out only when "Auto assign rooms" is on in the queue settings.
    const autoAssignRooms = settings.queueSettings?.autoAssignRooms === true;
    const roomsInUse = new Set(entries.filter((e) => e.status === 'in-progress' && e.roomId).map((e) => e.roomId!));
    const availableRooms = autoAssignRooms
      ? (await listRooms(tid, { statuses: ['available', 'occupied'] })).filter((r) => !roomsInUse.has(r.id))
      : [];

    const changes: QueueOptimizationResult['changes'] = [];

    const inProgress = new Map<string, number>();
    const waiting = new Map<string, number>();
    const bump = (m: Map<string, number>, k: string, d: number) => m.set(k, (m.get(k) || 0) + d);
    // Mongo's populate dropped a doctor of another clinic; so does this.
    const clinicDoctor = (id: string | null) => (id && doctorById.has(id) ? id : null);
    for (const e of entries) {
      const did = clinicDoctor(e.doctorId);
      if (!did) continue;
      bump(e.status === 'in-progress' ? inProgress : waiting, did, 1);
    }

    for (const entry of entries) {
      const currentId = clinicDoctor(entry.doctorId);
      // 1. Rebalance waiting patients away from a busy doctor
      if (entry.status === 'waiting' && currentId) {
        if (entry.appointmentId && booked.get(entry.appointmentId)) continue; // patient booked this specific doctor
        if ((inProgress.get(currentId) || 0) === 0) continue; // current doctor isn't busy

        const currentWaiting = waiting.get(currentId) || 0;
        const spec = doctorById.get(currentId)?.specialization;
        const candidate = doctors
          .filter((d) => d.id !== currentId)
          .filter((d) => (inProgress.get(d.id) || 0) === 0)
          .filter((d) => (waiting.get(d.id) || 0) + 1 < currentWaiting)
          .filter((d) => !spec || !d.specialization || d.specialization === spec)
          .sort((a, b) => (waiting.get(a.id) || 0) - (waiting.get(b.id) || 0))[0];

        if (candidate && (await reassignWaitingDoctor(tid, entry.id, currentId, candidate.id))) {
          bump(waiting, currentId, -1);
          bump(waiting, candidate.id, 1);
          changes.push({
            queueId: entry.id,
            action: 'reassigned',
            reason: 'Current doctor is busy; moved to a free doctor with a shorter queue',
            oldValue: doctorLabel(doctorById.get(currentId)),
            newValue: doctorLabel(candidate),
          });
        }
      }

      // 2. Give in-progress patients without a room a free one (each room used once)
      if (!entry.roomId && entry.status === 'in-progress' && availableRooms.length > 0) {
        const room = availableRooms.shift()!;
        await setQueueRoom(tid, entry.id, room.id);
        changes.push({
          queueId: entry.id,
          action: 'reassigned',
          reason: 'Assigned to available room',
          oldValue: null,
          newValue: room.name,
        });
      }
    }

    const waitingEntries = entries.filter((e) => e.status === 'waiting');
    const totalWaitMs = waitingEntries.reduce((sum, e) => sum + (Date.now() - new Date(e.queuedAt).getTime()), 0);
    const averageWaitTime = waitingEntries.length > 0 ? totalWaitMs / waitingEntries.length / 1000 / 60 : 0;

    return {
      optimized: changes.length > 0,
      changes,
      metrics: {
        averageWaitTime: Math.round(averageWaitTime * 100) / 100,
        totalPatients: entries.length,
        doctorsAvailable: doctors.length,
        roomsAvailable: availableRooms.length,
      },
    };
  } catch (error: any) {
    logger.error('Error optimizing queue', error as Error, { tenantId: String(tenantId) });
    return emptyResult;
  }
}

/**
 * Auto-optimize queue when new patient joins
 */
export async function autoOptimizeQueueOnJoin(
  queueId: string,
  tenantId: string
): Promise<QueueOptimizationResult | null> {
  try {
    return await optimizeQueue(tenantId);
  } catch (error: any) {
    logger.error('Error in auto queue optimization', error as Error, { queueId: String(queueId), tenantId: String(tenantId) });
    return null;
  }
}

/**
 * Optimize queue scheduling based on appointment patterns
 */
export async function optimizeQueueScheduling(
  tenantId: string
): Promise<{
  success: boolean;
  recommendations: Array<{
    type: 'time-slot' | 'doctor-assignment' | 'room-allocation';
    recommendation: string;
    impact: 'high' | 'medium' | 'low';
  }>;
}> {
  if (!validTenant(tenantId)) {
    logger.error('optimizeQueueScheduling called with invalid tenantId', new Error('Invalid tenantId'), { tenantId: String(tenantId) });
    return { success: false, recommendations: [] };
  }

  try {
    const recommendations: Array<{
      type: 'time-slot' | 'doctor-assignment' | 'room-allocation';
      recommendation: string;
      impact: 'high' | 'medium' | 'low';
    }> = [];

    // Last 30 days
    const appointments = await appointmentsSince(tenantId.toLowerCase(), new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));

    // Peak hours, from the clinic-local "HH:mm" appointment time
    const hourCounts: Record<number, number> = {};
    for (const apt of appointments || []) {
      const m = /^(\d{1,2}):/.exec(apt.appointmentTime || '');
      if (!m) continue;
      const hour = Number(m[1]);
      hourCounts[hour] = (hourCounts[hour] || 0) + 1;
    }

    const hourEntries = Object.entries(hourCounts);
    if (hourEntries.length > 0) {
      const [peakHour] = hourEntries.reduce((a, b) => (b[1] > a[1] ? b : a));
      if (parseInt(peakHour, 10) >= 9 && parseInt(peakHour, 10) <= 11) {
        recommendations.push({
          type: 'time-slot',
          recommendation: `Peak hours are ${peakHour}:00. Consider adding more time slots or doctors during this period.`,
          impact: 'high',
        });
      }
    }

    const doctorWorkloads: Record<string, number> = {};
    for (const apt of appointments || []) {
      const doctorId = apt.doctorId;
      if (doctorId) {
        doctorWorkloads[doctorId] = (doctorWorkloads[doctorId] || 0) + 1;
      }
    }

    const workloads = Object.values(doctorWorkloads);
    if (workloads.length > 1) {
      const maxWorkload = Math.max(...workloads);
      const avgWorkload = workloads.reduce((a, b) => a + b, 0) / workloads.length;
      if (maxWorkload > avgWorkload * 1.5) {
        recommendations.push({
          type: 'doctor-assignment',
          recommendation: 'Some doctors have significantly higher workload. Consider redistributing appointments.',
          impact: 'medium',
        });
      }
    }

    return {
      success: true,
      recommendations,
    };
  } catch (error: any) {
    logger.error('Error optimizing queue scheduling', error as Error, { tenantId: String(tenantId) });
    return {
      success: false,
      recommendations: [],
    };
  }
}
