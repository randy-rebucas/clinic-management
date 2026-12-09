import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { updatePatientSchema } from '@/lib/patient-schema';
import { normalizePhone } from '@/lib/phone';
import { revokeAllPatientAccess } from '@/app/api/patients/auth/shared';
import { getClinicPatient, PatientInputError, removeClinicPatient, updateClinicPatient } from '@/lib/data/patients';
import { NOT_NULL_VIOLATION, pgError } from '@/lib/db/errors';
import { changedFields, logPatientChange, patientChanges, patientLabel } from '../_lib/patient-audit';
import { sharedSignInChanges } from '../_lib/shared-record';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'patients', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Patient');
    // Only the files this clinic uploaded, by name and size: contents open through ./files/[fileId].
    const patient = await getClinicPatient(ctx.tenantId, id);
    if (!patient) return notFound('Patient');
    return NextResponse.json({ success: true, data: patient });
  } catch (error) {
    console.error('Error fetching patient:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch patient' },
      { status: 500 }
    );
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'patients', 'update');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Patient');

    const parsed = await parseBody(request, updatePatientSchema);
    if (isValidationError(parsed)) return parsed;
    // A field sent blank is cleared rather than ignored (otherwise a middle name, PhilHealth number
    // or condition could never be removed); grouped fields keep the keys the form doesn't edit
    // (identifiers.other, the legacy emergencyContact.relation). See updateClinicPatient.

    // As it was, for the audit entry and the login check below.
    const sent = Object.keys(parsed.data);
    const before = await getClinicPatient(ctx.tenantId, id);
    if (!before) return notFound('Patient');

    // A record shared with other clinics carries the patient's sign-in for all of them: a new phone
    // or email would let one clinic's staff sign in as the patient and read every clinic's records.
    const locked = sharedSignInChanges(before, parsed.data, ctx.tenantId);
    if (locked.length) {
      return NextResponse.json(
        {
          success: false,
          code: 'SHARED_RECORD',
          error: "This patient is also seen at another clinic, so their mobile number, email and birth date can't be changed here. Contact MyClinicSoft support to update them.",
          fields: locked,
        },
        { status: 409 }
      );
    }

    // The record joined a cross-clinic login on its phone + birth date (linked-records.ts). When
    // either changes it leaves that login, and a new phone also ends the old number's sessions;
    // the next OTP sign-in with the new number links it again.
    let phoneChanged = false;
    let clearAccountId = false;
    if ('phone' in parsed.data || 'dateOfBirth' in parsed.data) {
      const day = (v: unknown) => {
        const d = v ? new Date(v as string) : null;
        return d && !isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : String(v ?? '');
      };
      const samePhone = (a: unknown, b: unknown) => (normalizePhone(String(a ?? '')) ?? String(a ?? '')) === (normalizePhone(String(b ?? '')) ?? String(b ?? ''));
      phoneChanged = 'phone' in parsed.data && !samePhone(before.phone, parsed.data.phone);
      const dobChanged = 'dateOfBirth' in parsed.data && day(before.dateOfBirth) !== day(parsed.data.dateOfBirth);
      clearAccountId = (phoneChanged || dobChanged) && !!before.accountId;
    }

    // A staff save is the clinic vouching for the record (see Patient.selfRegistered).
    const patient = await updateClinicPatient(ctx.tenantId, id, parsed.data, { clearAccountId });
    if (!patient) return notFound('Patient');
    if (phoneChanged) await revokeAllPatientAccess(id);

    const changes = patientChanges(before, patient, sent);
    const confirmed = before.selfRegistered === true;
    const unlinked = clearAccountId;
    if (changes.length || confirmed || unlinked) {
      const said = [
        changes.length ? `Changed ${changedFields(changes)}` : null,
        confirmed ? 'confirmed the self-registered record' : null,
        unlinked ? 'the patient app login was unlinked (phone or birth date changed)' : null,
      ].filter(Boolean).join('; ');
      await logPatientChange(ctx, request, {
        action: 'update',
        patientId: id,
        description: said.charAt(0).toUpperCase() + said.slice(1),
        changes,
      });
    }

    return NextResponse.json({ success: true, data: patient });
  } catch (error: any) {
    // A date that doesn't parse, or a required field (birth date) sent blank.
    if (error instanceof PatientInputError || pgError(error)?.code === NOT_NULL_VIOLATION) {
      return NextResponse.json(
        { success: false, error: error instanceof PatientInputError ? error.message : 'Invalid patient data' },
        { status: 400 }
      );
    }
    console.error('Error updating patient:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update patient' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'patients', 'delete');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Patient');

    // A patient shared with other clinics is only unlinked from this one.
    const result = await removeClinicPatient(ctx.tenantId, id);
    if (result.outcome === 'none') return notFound('Patient');
    if (result.outcome === 'in-use') {
      return NextResponse.json(
        {
          success: false,
          code: 'PATIENT_HAS_RECORDS',
          error: "This patient has visits, appointments, bills or other records, so the record can't be deleted. Mark the patient inactive instead.",
        },
        { status: 409 }
      );
    }

    // Named in words: once the record is gone the entry can no longer look the patient up.
    const { patient } = result;
    const who = `${patientLabel({ ...patient, suffix: patient.suffix ?? undefined })}${patient.patientCode ? ` (${patient.patientCode})` : ''}`;
    await logPatientChange(ctx, request, {
      action: 'delete',
      patientId: id,
      description: result.outcome === 'unlinked'
        ? `Removed ${who} from this clinic; the record stays with ${result.otherClinics} other clinic${result.otherClinics === 1 ? '' : 's'}`
        : `Deleted the record of ${who}`,
    });
    return NextResponse.json({ success: true, data: {} });
  } catch (error) {
    console.error('Error deleting patient:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete patient' },
      { status: 500 }
    );
  }
}
