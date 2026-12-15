import { redirect } from 'next/navigation';
import { userNames } from '@/lib/data/users';
import { verifySession } from '@/app/lib/dal';
import { denyPage, getPermissionChecker } from '@/app/lib/auth-helpers';

export interface PrescriptionsPageContext {
  canWrite: boolean;
  /** Doctors open on their own prescriptions; everyone else on the whole clinic. */
  isDoctor: boolean;
  /** The signed-in user's name, shown on the signature line of a new prescription. */
  providerName: string;
}

export interface PrescriptionDetailPermissions {
  /** Record a dispense, cancel or close (prescriptions:update). */
  canUpdate: boolean;
  /** Record a dispense only (prescriptions:update or prescriptions:dispense). */
  canDispense: boolean;
  canSeePatient: boolean;
  canSeeVisit: boolean;
}

export async function loadPrescriptionDetailPermissions(): Promise<PrescriptionDetailPermissions> {
  const session = await verifySession();
  if (!session) redirect('/login');

  const can = await getPermissionChecker(session);
  if (!can('prescriptions', 'read')) await denyPage(session, 'prescriptions', 'read', '/dashboard?error=access_denied');

  const canUpdate = can('prescriptions', 'update');
  return { canUpdate, canDispense: canUpdate || can('prescriptions', 'dispense'), canSeePatient: can('patients', 'read'), canSeeVisit: can('visits', 'read') };
}

export async function loadPrescriptionsPageContext(): Promise<PrescriptionsPageContext> {
  const session = await verifySession();
  if (!session) redirect('/login');

  const can = await getPermissionChecker(session);
  if (!can('prescriptions', 'read')) await denyPage(session, 'prescriptions', 'read', '/dashboard?error=access_denied');

  const name = (await userNames([session.userId])).get(session.userId);

  return {
    canWrite: can('prescriptions', 'write'),
    isDoctor: session.role === 'doctor',
    providerName: name || session.email,
  };
}
