import { NextRequest, NextResponse, after } from 'next/server';
import { logRecordOpened } from '@/lib/audit';
import { isAdmin, requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { updatePrescriptionSchema } from '@/lib/prescription-schema';
import { patientAtClinic } from '@/lib/data/appointments';
import { visitExists } from '@/lib/data/visits';
import { findTenantAccount } from '@/lib/data/users';
import {
  deletePrescription,
  getPrescription,
  getPrescriptionRow,
  medicineDetails,
  updatePrescription,
  type PrescriptionValues,
} from '@/lib/data/prescriptions';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'prescriptions', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;

    if (!isValidId(id)) {
      return NextResponse.json(
        { success: false, error: 'Invalid prescription ID format' },
        { status: 400 }
      );
    }

    // Allergies travel with the prescription: whoever dispenses it should see them first.
    const prescriptionData = await getPrescription(tenantId, id, {
      patientFields: ['firstName', 'lastName', 'patientCode', 'phone', 'dateOfBirth', 'allergies'],
      visitFields: ['visitCode', 'date', 'followUpDate'],
    });
    if (!prescriptionData) return notFound('Prescription');

    // The medicine details of medications picked from the clinic's list.
    const medicines = await medicineDetails(
      tenantId,
      prescriptionData.medications.map((m) => m.medicineId).filter(Boolean)
    );
    for (const medication of prescriptionData.medications) {
      const medicine = medication.medicineId ? medicines.get(medication.medicineId) : undefined;
      if (medicine) medication.medicine = medicine;
    }

    const patientId = (prescriptionData.patient as { _id?: string } | null)?._id;
    after(() =>
      logRecordOpened({ session, tenantId, resource: 'prescription', resourceId: id, patientId, request })
    );
    return NextResponse.json({ success: true, data: prescriptionData });
  } catch (error: any) {
    console.error('Error fetching prescription:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch prescription' },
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
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'prescriptions', 'update');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Prescription');

    const parsed = await parseBody(request, updatePrescriptionSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    if (body.patient && !(await patientAtClinic(tenantId, body.patient))) {
      return NextResponse.json({ success: false, error: 'Invalid patient' }, { status: 400 });
    }
    if (body.visit && !(await visitExists(tenantId, body.visit))) {
      return NextResponse.json({ success: false, error: 'Invalid visit' }, { status: 400 });
    }
    if (body.prescribedBy && body.prescribedBy !== session.userId) {
      const current = await getPrescriptionRow(tenantId, id);
      if (!current) return notFound('Prescription');
      // Moving a prescription to another doctor's name (and signature) is for an admin only.
      if ((current.prescribedById ?? '') !== body.prescribedBy.toLowerCase() && !isAdmin(session)) {
        return NextResponse.json({ success: false, error: 'You can only prescribe under your own name.' }, { status: 403 });
      }
      if (!(await findTenantAccount(tenantId, { id: body.prescribedBy.toLowerCase() }))) {
        return NextResponse.json({ success: false, error: 'Invalid prescriber' }, { status: 400 });
      }
    }

    const values: PrescriptionValues = {
      patientId: body.patient,
      visitId: body.visit,
      prescribedById: body.prescribedBy,
      medications: body.medications,
      notes: body.notes,
      status: body.status,
      digitalSignature: body.digitalSignature ? { ...body.digitalSignature, signedAt: new Date().toISOString() } : undefined,
      drugInteractions: body.drugInteractions,
    };
    if (['patient', 'visit', 'prescribedBy', 'medications', 'notes', 'digitalSignature'].some((k) => (body as Record<string, unknown>)[k] !== undefined)) {
      values.contentAuthorId = session.userId;
    }

    const row = await updatePrescription(tenantId, id, values);
    if (!row) return notFound('Prescription');

    const prescription = await getPrescription(tenantId, row.id, {});
    return NextResponse.json({ success: true, data: prescription });
  } catch (error: any) {
    console.error('Error updating prescription:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update prescription' },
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

  const permissionCheck = await requirePermission(ctx.session, 'prescriptions', 'delete');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Prescription');

    const outcome = await deletePrescription(ctx.tenantId, id);
    if (outcome === 'missing') return notFound('Prescription');
    if (outcome === 'has-records') {
      return NextResponse.json(
        {
          success: false,
          code: 'PRESCRIPTION_HAS_RECORDS',
          error: 'This prescription has stock records against it and cannot be deleted. Cancel it instead.',
        },
        { status: 409 }
      );
    }

    return NextResponse.json({ success: true, data: {} });
  } catch (error: any) {
    console.error('Error deleting prescription:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete prescription' },
      { status: 500 }
    );
  }
}
