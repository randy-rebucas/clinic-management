import { closeOpenAppointment } from '@/lib/data/appointments';
import { appointmentStatusWebhook } from '@/lib/webhook-model-hooks';
import { dayRangeInTz } from '@/lib/tz';
import { getTenantTimezone } from './shared';

interface UpdateAppointmentFromQueueParams {
  queueId: string;
  patientId: string;
  appointmentId?: string | null;
  newQueueStatus: string;
  tenantId?: string;
  skipAutomation?: boolean; // Prevent circular automation
}

// Only terminal queue states map onto Appointment's status enum; 'waiting' and
// 'in-progress' have no appointment equivalent and must not downgrade a confirmation.
const STATUS_MAP: Record<string, 'completed' | 'cancelled' | 'no-show'> = {
  completed: 'completed',
  cancelled: 'cancelled',
  'no-show': 'no-show',
};

/**
 * Updates appointment status based on queue status changes
 * This maintains data consistency between the queue and appointment systems
 */
export async function updateAppointmentFromQueue(params: UpdateAppointmentFromQueueParams): Promise<void> {
  const { patientId, appointmentId, newQueueStatus, tenantId, skipAutomation } = params;

  if (skipAutomation || !tenantId) {
    return;
  }

  try {
    const status = STATUS_MAP[newQueueStatus];
    if (!status) return;

    // Without a direct link, only touch the patient's appointment for today; never a future one.
    const day = appointmentId ? undefined : dayRangeInTz(new Date(), await getTenantTimezone(tenantId));
    const changed = await closeOpenAppointment(String(tenantId), { patientId: String(patientId), appointmentId, day, status });
    if (changed) appointmentStatusWebhook([changed]);
  } catch (error) {
    console.error('[Appointment Automation] Error updating appointment from queue:', error);
    // Don't throw - we don't want to fail queue operations if appointment update fails
  }
}
