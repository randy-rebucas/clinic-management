import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import type { PatientSessionPayload } from '@/app/lib/patient-auth';
import type { SignInPatient } from '@/lib/data/patient-auth';
import { ownedDocumentRequestDoc } from '@/lib/data/patient-app-schedule';
import type { DocumentRequestDoc } from '@/lib/data/document-requests';
import { activeSessionPatient } from '../../_lib/owned-record';
import { linkedRecords, type LinkedRecords } from '../../_lib/linked-records';
import { scopedTenantIds } from '../../_lib/patient-scope';

/** The signed-in, active patient and their linked records, or the response to send instead. */
export async function signedInPatient(
  request: NextRequest,
  session: PatientSessionPayload
): Promise<{ patient: SignInPatient; linked: LinkedRecords } | NextResponse> {
  const patient = await activeSessionPatient(request, session);
  if (patient instanceof NextResponse) return patient;
  return { patient, linked: await linkedRecords(patient) };
}

export const requestNotFound = () => NextResponse.json({ success: false, error: 'Request not found' }, { status: 404 });

/** One of this person's document requests, at a clinic the session can see. Null otherwise. */
export async function ownedDocumentRequest(
  id: string,
  linked: LinkedRecords,
  session: { tid?: string | null }
): Promise<DocumentRequestDoc | null> {
  return ownedDocumentRequestDoc({ patientIds: linked.patientIds, tenantIds: scopedTenantIds(linked.tenantIds, session) }, id);
}
