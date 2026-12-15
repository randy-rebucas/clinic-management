import { closeLiveEntryForAppointment } from '@/lib/data/queue';

interface UpdateQueueFromAppointmentParams {
  appointmentId: string;
  patientId: string;
  newAppointmentStatus: string;
  queueId?: string | null;
  tenantId?: string;
  skipAutomation?: boolean; // Prevent circular automation
}

// Only terminal appointment states are pushed to the queue; scheduling changes
// must not reset an entry that is already being served.
const STATUS_MAP: Record<string, 'completed' | 'cancelled' | 'no-show'> = {
  completed: 'completed',
  cancelled: 'cancelled',
  'no-show': 'no-show',
};

/**
 * Updates queue status based on appointment status changes
 * This maintains data consistency when appointments are updated directly
 */
export async function updateQueueFromAppointment(params: UpdateQueueFromAppointmentParams): Promise<void> {
  const { appointmentId, patientId, newAppointmentStatus, queueId, tenantId, skipAutomation } = params;

  if (skipAutomation || !tenantId) {
    return;
  }

  try {
    const status = STATUS_MAP[newAppointmentStatus];
    if (!status) return;

    // Only active entries are synced so a finished queue entry is never reopened.
    const closed = await closeLiveEntryForAppointment(String(tenantId), {
      patientId: String(patientId),
      appointmentId: String(appointmentId),
      queueId: queueId ? String(queueId) : null,
      status,
    });
    if (closed) {
      // Someone left the line: tell the patients behind them.
      const { notifyQueuePositions } = await import('./queue-notifications');
      void notifyQueuePositions(String(tenantId));
    }
  } catch (error) {
    console.error('[Queue Automation] Error updating queue from appointment:', error);
    // Don't throw - we don't want to fail appointment operations if queue update fails
  }
}
