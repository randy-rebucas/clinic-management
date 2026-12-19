import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { recordPatientRefused } from '@/lib/audit';
import { patientAuthError, verifyPatientAuth, type PatientSessionPayload } from '@/app/lib/patient-auth';
import { isHexId } from '@/lib/db/ids';
import { getSignInPatient, type SignInPatient } from '@/lib/data/patient-auth';
import type { RecordScope } from '@/lib/data/patient-app';
import { requireActiveEmcr, type EmcrFeature } from '@/lib/emcr/activation';
import { scopedTenantIds } from './patient-scope';
import { linkedRecords, type LinkedRecords } from './linked-records';

/**
 * The signed-in patient's record, refusing a missing (404) or inactive (403, audited) one: the
 * opening of every `/api/patients/me/*` route.
 */
export async function activeSessionPatient(
  request: NextRequest,
  session: PatientSessionPayload
): Promise<SignInPatient | NextResponse> {
  const id = String(session.patientId ?? '').toLowerCase();
  const patient = isHexId(id) ? await getSignInPatient(id) : null;
  if (!patient) {
    return NextResponse.json({ success: false, error: 'Patient not found.' }, { status: 404 });
  }
  if (patient.active === false) {
    await recordPatientRefused(patient, request, 'access');
    return NextResponse.json({ success: false, error: 'Account is inactive.' }, { status: 403 });
  }
  return patient;
}

export type OwnedRecordContext = {
  session: PatientSessionPayload;
  /** The signed-in record; `tenantIds` is the union over its linked records. */
  patient: SignInPatient;
  linked: LinkedRecords;
  /** The record id asked for (lowercase hex). */
  id: string;
  /** This patient's records, at their clinics (narrowed to the session's clinic when it carries one). */
  scope: RecordScope;
};

/**
 * Shared front half of the `/api/patients/me/<resource>/[id]` detail routes: authenticate
 * (cookie or Bearer), refuse inactive patients, validate the id and build the ownership scope
 * that matches the list routes (own records, at the patient's clinics).
 */
export async function ownedRecordContext(
  request: NextRequest,
  id: string,
  notFoundLabel: string,
  /** eMCR feature this record type needs (paid); none for records that stay free. */
  feature?: EmcrFeature
): Promise<OwnedRecordContext | NextResponse> {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);
  if (feature) {
    const locked = await requireActiveEmcr(session, feature);
    if (locked) return locked;
  }

  const patient = await activeSessionPatient(request, session);
  if (patient instanceof NextResponse) return patient;

  if (!isHexId(id)) {
    return NextResponse.json({ success: false, error: `${notFoundLabel} not found.` }, { status: 404 });
  }

  const linked = await linkedRecords(patient);
  const scope: RecordScope = { patientIds: linked.patientIds, tenantIds: scopedTenantIds(linked.tenantIds, session) };

  return { session, patient: { ...patient, tenantIds: linked.tenantIds }, linked, id: id.toLowerCase(), scope };
}

export function isOwnedRecordError(value: OwnedRecordContext | NextResponse): value is NextResponse {
  return value instanceof NextResponse;
}

export function recordNotFound(label: string) {
  return NextResponse.json({ success: false, error: `${label} not found.` }, { status: 404 });
}
