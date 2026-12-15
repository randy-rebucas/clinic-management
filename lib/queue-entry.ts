import 'server-only';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { seatPatientOnce, type SeatResult } from '@/lib/data/queue';

export type NewQueueEntry = {
  tenantId: string;
  patient: { id: string; firstName: string; lastName: string };
  queueType: 'appointment' | 'walk-in' | 'follow-up';
  appointmentId?: string | null;
  visitId?: string | null;
  doctorId?: string | null;
  roomId?: string | null;
  priority?: number;
  notes?: string;
  /** Set when the patient is already at the clinic (self check-in from the app). */
  checkIn?: { method: 'manual' | 'qr_code' | 'kiosk' | 'app' };
};

/**
 * Seat a patient in a clinic's queue: next number for the clinic-local day, with the check-in QR.
 * A patient who already has a live entry here isn't seated twice: that entry comes back instead.
 */
export async function createQueueEntry(input: NewQueueEntry): Promise<SeatResult> {
  const tenantId = String(input.tenantId);
  const tz = await getTenantTimezone(tenantId);
  return seatPatientOnce({ ...input, tenantId }, tz);
}
