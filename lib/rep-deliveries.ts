import 'server-only';
import { notifyStaff } from '@/lib/notify';
import { notifyRep } from '@/lib/rep-notify';

/** Most lines one delivery may carry. */
export const MAX_DELIVERY_LINES = 20;

const CLINIC_AUDIENCE_ROLES = ['admin', 'owner'];

/** What the notifications read of a delivery (a lean doc). */
type DeliveryLike = {
  _id: unknown;
  userId?: unknown;
  clinicId?: unknown;
  clinicName?: string;
  visitId?: unknown;
  repName?: string;
  repCompany?: string | null;
  kind: string;
  lines: { productName: string; strength?: string | null; quantity: number; unit: string }[];
};

type VisitForDelivery = { clinicId?: unknown; linkedClinicId?: unknown; status: string };

/**
 * The clinic a visit's deliveries go to, or null when it can't carry one: an approved or
 * completed booking (not a request, decline, cancel or no-show), or an own log entry the rep
 * linked to a clinic, unless cancelled.
 */
export function deliveryClinicOf(visit: VisitForDelivery): string | null {
  if (visit.clinicId) {
    return ['scheduled', 'completed'].includes(visit.status) ? String(visit.clinicId).toLowerCase() : null;
  }
  if (visit.linkedClinicId && visit.status !== 'cancelled') return String(visit.linkedClinicId).toLowerCase();
  return null;
}

/** "3 lines" / "Amlodipine 5 mg × 20 boxes", for notifications. */
function summary(d: Pick<DeliveryLike, 'lines'>): string {
  if (d.lines.length !== 1) return `${d.lines.length} products`;
  const l = d.lines[0];
  return `${[l.productName, l.strength].filter(Boolean).join(' ')} × ${l.quantity} ${l.unit}`;
}

/** Tell the clinic's admins a rep recorded a delivery for them to confirm. */
export async function notifyClinicOfDelivery(d: Pick<DeliveryLike, '_id' | 'clinicId' | 'repName' | 'repCompany' | 'kind' | 'lines'>) {
  const who = d.repCompany ? `${d.repName} (${d.repCompany})` : d.repName;
  try {
    await notifyStaff({
      tenantId: String(d.clinicId),
      audience: { roles: CLINIC_AUDIENCE_ROLES },
      type: 'visit',
      priority: 'normal',
      title: d.kind === 'sample' ? 'Rep samples to confirm' : 'Rep delivery to confirm',
      message: `${who} recorded ${summary(d)} for your clinic. Confirm what you received.`,
      actionUrl: `/medical-reps?tab=deliveries&delivery=${String(d._id)}`,
      sender: { kind: 'system', name: who },
      metadata: { repDeliveryId: String(d._id) },
    });
  } catch (error) {
    console.error('[rep-deliveries] clinic notification failed:', error);
  }
}

/** Tell the rep the clinic's answer (opens the visit): stored in their inbox, pushed unless they switched push off. */
export async function notifyRepOfDelivery(
  d: Pick<DeliveryLike, '_id' | 'userId' | 'clinicName' | 'visitId' | 'kind' | 'lines'>,
  event: 'received' | 'rejected',
  note?: string
) {
  try {
    const what = d.kind === 'sample' ? 'samples' : 'delivery';
    const body =
      event === 'received'
        ? `${d.clinicName} confirmed your ${what}: ${summary(d)}.`
        : `${d.clinicName} didn't confirm your ${what}: ${summary(d)}.`;
    await notifyRep(
      { userId: d.userId },
      {
        kind: 'delivery',
        title: event === 'received' ? 'Delivery confirmed' : 'Delivery not confirmed',
        body: note ? `${body} ${note}`.slice(0, 240) : body,
        screen: 'visits',
        id: String(d.visitId),
        tag: `medrep-delivery-${String(d._id)}`,
      }
    );
  } catch (error) {
    console.error('[rep-deliveries] rep notification failed:', error);
  }
}

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
