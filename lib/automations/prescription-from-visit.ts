import { createAuditLog } from '@/lib/audit';
import { sendEmail, escapeHtml } from '@/lib/email';
import { getVisitRow, populateVisits, visitDocs, type VisitDoc } from '@/lib/data/visits';
import { prescriptionFromVisitOnce, updatePrescription, getPrescription, type MedicationInput } from '@/lib/data/prescriptions';
import { getTenantTimezone, displayDate } from './shared';
import { type IdLike } from '@/lib/db/ids';

interface CreatePrescriptionFromVisitParams {
  visitId: IdLike | string;
  tenantId?: IdLike | string;
  createdBy?: string;
  shouldSendNotification?: boolean;
}

interface MedicationFromTreatmentPlan {
  name: string;
  dosage?: string;
  frequency?: string;
  quantity?: number;
  duration?: string;
  instructions?: string;
}

/** "7 days", "2 weeks", "1 month" → days. */
function durationToDays(duration?: string): number | undefined {
  const match = duration?.match(/(\d+)\s*(day|week|month)/i);
  if (!match) return undefined;
  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  return unit === 'day' ? value : unit === 'week' ? value * 7 : value * 30;
}

/** The visit's treatment-plan medications as prescription medications. */
function prescriptionMedications(visit: VisitDoc): MedicationInput[] {
  const meds = ((visit.treatmentPlan as { medications?: MedicationFromTreatmentPlan[] } | undefined)?.medications ?? []);
  return meds.map((med) => ({
    name: med.name,
    dose: med.dosage,
    frequency: med.frequency,
    quantity: med.quantity,
    durationDays: durationToDays(med.duration),
    instructions: med.instructions || [med.dosage, med.frequency, med.duration].filter(Boolean).join(' ') || 'As directed',
  }));
}

async function loadVisit(tenantId: string, visitId: string, withPatient: boolean): Promise<VisitDoc | null> {
  const row = await getVisitRow(tenantId, visitId);
  if (!row) return null;
  const [visit] = await visitDocs([row]);
  if (withPatient) await populateVisits(tenantId, [visit], { patientFields: ['firstName', 'lastName', 'email', 'phone'], providerFields: false });
  return visit;
}

/**
 * Automatically create prescription from visit treatmentPlan.medications
 * Called when a visit is created or updated with medications
 */
export async function createPrescriptionFromVisit(params: CreatePrescriptionFromVisitParams) {
  const { visitId, createdBy, shouldSendNotification = true } = params;

  try {
    if (!params.tenantId) {
      throw new Error('Tenant is required');
    }
    const tenantId = String(params.tenantId).toLowerCase();

    // Fetch the visit with populated patient data
    const visit = await loadVisit(tenantId, String(visitId), true);
    if (!visit) {
      throw new Error('Visit not found');
    }

    // Check if visit has medications in treatment plan
    const medications = prescriptionMedications(visit);
    if (medications.length === 0) {
      return null;
    }

    const patient = visit.patient as { _id?: string; firstName?: string; lastName?: string; email?: string } | null;
    const signature = visit.digitalSignature as { providerName?: string; signatureData?: string; signedAt?: Date | string } | undefined;

    // One prescription per visit: an existing one is returned as it is. The code comes from the
    // shared 'prescription' counter, so manual and automatic codes never collide.
    const outcome = await prescriptionFromVisitOnce(tenantId, String(visitId), () => ({
      patientId: (patient?._id ?? (visit.patient as unknown as string)) as string,
      visitId: visit._id,
      prescribedById: (visit.provider as string | undefined) || createdBy || null,
      contentAuthorId: createdBy ?? null,
      issuedAt: new Date(),
      medications,
      status: 'active',
      printable: true,
      notes: `Generated automatically from visit ${visit.visitCode}`,
      // Copy digital signature from visit if available
      digitalSignature: signature
        ? {
            providerName: signature.providerName,
            signatureData: signature.signatureData,
            signedAt: signature.signedAt ? new Date(signature.signedAt).toISOString() : undefined,
          }
        : null,
    }));
    if (!outcome) return null;
    const prescription = outcome.doc;
    if (!outcome.created) return prescription;
    const prescriptionCode = String(prescription.prescriptionCode);

    // Log creation
    await createAuditLog({
      userId: createdBy || 'system',
      userEmail: 'system',
      userRole: 'system',
      tenantId,
      action: 'create',
      resource: 'prescription',
      resourceId: prescription._id,
      description: `Prescription ${prescriptionCode} created automatically from visit ${visit.visitCode}`,
      metadata: {
        visitId: String(visitId),
        medicationCount: medications.length,
        automated: true,
      },
    });

    // Send notifications if enabled
    // Patients have no User account, so only email is sent (no in-app notification).
    if (shouldSendNotification && patient?.email) {
      const tz = await getTenantTimezone(tenantId);
      sendEmail({
        to: patient.email,
        subject: 'New Prescription Available',
        html: `<p>Dear ${escapeHtml(patient.firstName)} ${escapeHtml(patient.lastName)},</p>
                <p>Your prescription from your visit is now available.</p>
                <p><strong>Prescription Code:</strong> ${escapeHtml(prescriptionCode)}</p>
                <p><strong>Visit Code:</strong> ${escapeHtml(visit.visitCode as string)}</p>
                <p><strong>Visit Date:</strong> ${escapeHtml(displayDate(visit.date as Date, tz))}</p>
                <p><strong>Medications:</strong></p>
                <ul>${medications.map((m) => `<li>${escapeHtml(m.name)} - ${escapeHtml(m.instructions ?? '')}</li>`).join('')}</ul>`,
      }).catch((error: unknown) => {
        console.error('Error sending prescription email:', error);
      });
    }

    return prescription;
  } catch (error) {
    console.error('Error creating prescription from visit:', error);
    throw error;
  }
}

/**
 * Update existing prescription when visit medications are updated
 */
export async function updatePrescriptionFromVisit(params: CreatePrescriptionFromVisitParams) {
  const { visitId, createdBy } = params;

  try {
    if (!params.tenantId) {
      throw new Error('Tenant is required');
    }
    const tenantId = String(params.tenantId).toLowerCase();

    const visit = await loadVisit(tenantId, String(visitId), false);
    if (!visit) {
      throw new Error('Visit not found');
    }

    const existing = await prescriptionFromVisitOnce(tenantId, String(visitId), null);
    if (!existing) {
      // No existing prescription, create new one
      return await createPrescriptionFromVisit(params);
    }
    const prescription = existing.doc;

    // A dispensed or closed prescription is a record of what was given; don't rewrite it.
    if (prescription.status !== 'active') {
      return prescription;
    }

    // Check if visit has medications
    const medications = prescriptionMedications(visit);
    if (medications.length === 0) {
      return prescription;
    }

    // Update prescription
    await updatePrescription(tenantId, prescription._id, {
      medications,
      ...(createdBy ? { contentAuthorId: createdBy } : {}),
    });

    // Log update
    await createAuditLog({
      userId: createdBy || 'system',
      userEmail: 'system',
      userRole: 'system',
      tenantId,
      action: 'update',
      resource: 'prescription',
      resourceId: prescription._id,
      description: `Prescription ${prescription.prescriptionCode} updated from visit ${visit.visitCode}`,
      metadata: {
        visitId: String(visitId),
        medicationCount: medications.length,
        automated: true,
      },
    });

    return (await getPrescription(tenantId, prescription._id)) ?? prescription;
  } catch (error) {
    console.error('Error updating prescription from visit:', error);
    throw error;
  }
}
