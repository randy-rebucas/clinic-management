import 'server-only';
import { clinicDisplayNames } from '@/lib/data/tenants';
import { repNotifyTarget } from '@/lib/data/reps';
import { notifyStaff } from '@/lib/notify';
import { notifyRep } from '@/lib/rep-notify';

const CLINIC_AUDIENCE_ROLES = ['admin', 'owner'];

/** The name reps see for a clinic. */
export async function clinicDisplayName(tenantId: string | { toString(): string }): Promise<string> {
  const id = String(tenantId).toLowerCase();
  return (await clinicDisplayNames([id])).get(id) || 'A clinic';
}

/**
 * Tell a rep (opens Clinics): stored in their inbox and pushed unless they switched push off.
 * Nothing when they have no app account yet.
 */
async function pushRep(rep: { userId?: unknown; notificationsEnabled?: boolean }, title: string, body: string, tag: string, tenantId: string) {
  if (!rep.userId) return;
  await notifyRep(
    { userId: rep.userId, notificationsEnabled: rep.notificationsEnabled !== false },
    { kind: 'clinic', title, body, screen: 'clinics', id: tenantId, tag }
  );
}

/** A clinic added an existing rep to its representatives: tell the rep it's in their Clinics now. */
export async function notifyRepAddedByClinic(repId: unknown, tenantId: string | { toString(): string }) {
  const rep = await repNotifyTarget(repId);
  if (!rep) return;
  const clinic = await clinicDisplayName(tenantId);
  await pushRep(rep, 'New clinic', `${clinic} added you to its representatives. You can book visits there now.`, `medrep-clinic-${String(tenantId)}`, String(tenantId));
}

/** Tell a rep the clinic's answer to their access request. */
export async function notifyRepOfAccessAnswer(repId: unknown, tenantId: string | { toString(): string }, approved: boolean, note?: string) {
  const rep = await repNotifyTarget(repId);
  if (!rep) return;
  const clinic = await clinicDisplayName(tenantId);
  const body = approved ? `${clinic} accepted you. You can book visits there now.` : `${clinic} didn't accept your request.`;
  await pushRep(rep, approved ? 'Access granted' : 'Access not granted', note ? `${body} ${note}`.slice(0, 240) : body, `medrep-access-${String(tenantId)}`, String(tenantId));
}

/** Tell the clinic's admins a rep asked to be added. */
export async function notifyClinicOfAccessRequest(
  tenantId: string | { toString(): string },
  requestId: unknown,
  rep: { name: string; company?: string },
  message?: string
) {
  const who = rep.company ? `${rep.name} (${rep.company})` : rep.name;
  try {
    await notifyStaff({
      tenantId: String(tenantId),
      audience: { roles: CLINIC_AUDIENCE_ROLES },
      type: 'visit',
      priority: 'normal',
      title: 'Rep asks to work with you',
      message: message ? `${who}: ${message}`.slice(0, 300) : `${who} asks to be added to your representatives.`,
      actionUrl: `/medical-reps?tab=reps&request=${String(requestId)}`,
      sender: { kind: 'system', name: who },
      metadata: { repAccessRequestId: String(requestId) },
    });
  } catch (error) {
    console.error('[rep-access] clinic notification failed:', error);
  }
}

/** Tell the clinic's admins a rep took themselves off its representatives. */
export async function notifyClinicRepLeft(tenantId: string | { toString(): string }, rep: { name: string; company?: string }) {
  const who = rep.company ? `${rep.name} (${rep.company})` : rep.name;
  try {
    await notifyStaff({
      tenantId: String(tenantId),
      audience: { roles: CLINIC_AUDIENCE_ROLES },
      type: 'visit',
      priority: 'low',
      title: 'Rep left your list',
      message: `${who} took themselves off your representatives.`,
      actionUrl: '/medical-reps?tab=reps',
      sender: { kind: 'system', name: who },
      metadata: { repLeft: true },
    });
  } catch (error) {
    console.error('[rep-access] clinic notification failed:', error);
  }
}
