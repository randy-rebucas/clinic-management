import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { logDataExport } from '@/lib/audit';
import { patientRecordForClinic } from '@/lib/patient-attachments';
import { requireTenantSession, isTenantSessionError, notFound } from '@/lib/api/tenant-session';
import { getClinicPatientForExport } from '@/lib/data/patients';
import { exportPatientVisits } from '@/lib/data/visits';
import { listAppointments } from '@/lib/data/appointments';
import { patientPrescriptions } from '@/lib/data/prescriptions';
import { patientLabs } from '@/lib/data/lab-results';
import { listInvoices } from '@/lib/data/invoices';
import { patientDocumentsForExport } from '@/lib/data/patient-erasure';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';

const exportSchema = z.object({
  patientId: zObjectId,
});

/**
 * Export patient data (PH DPA - Right to Data Portability)
 */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  if (!isAdmin(session) && session.role !== 'doctor') {
    return refuseAccess(session, 'Forbidden - Admin or doctor access required', 'patient-data', 'export');
  }

  try {
    const parsed = await parseBody(request, exportSchema);
    if (isValidationError(parsed)) return parsed;
    const { patientId } = parsed.data;

    const pid = patientId.toLowerCase();
    const patient = (await getClinicPatientForExport(tenantId, pid)) as Record<string, any> | null;

    if (!patient) {
      return notFound('Patient');
    }
    // Only this clinic's files and family links, and no list of the other clinics they attend.
    const ownRecord = patientRecordForClinic(patient, tenantId);

    // Oldest first, as the records were stored. Documents leave out file URLs and OCR text.
    const [visits, appointments, prescriptions, labResults, invoices, documents] = await Promise.all([
      exportPatientVisits(tenantId, pid),
      listAppointments(tenantId, { patientId: pid, limit: 100_000, offset: 0 }).then((r) => r.rows),
      patientPrescriptions(tenantId, pid, { oldestFirst: true, limit: 100_000 }),
      patientLabs(tenantId, pid, { oldestFirst: true, limit: 100_000 }),
      listInvoices(tenantId, { patientId: pid }, { limit: 100_000 }).then((rows) => rows.reverse()),
      patientDocumentsForExport(tenantId, pid),
    ]);

    const exportData = {
      exportDate: new Date().toISOString(),
      patient: ownRecord,
      visits,
      appointments,
      prescriptions,
      labResults,
      invoices,
      documents,
    };

    await logDataExport(
      session.userId,
      session.email,
      session.role,
      'patient',
      patientId,
      request.headers.get('x-forwarded-for') || undefined,
      {
        exportType: 'data_portability',
        recordCount: {
          visits: visits.length,
          appointments: appointments.length,
          prescriptions: prescriptions.length,
          labResults: labResults.length,
          invoices: invoices.length,
          documents: documents.length,
        },
      },
      tenantId
    );

    return NextResponse.json({
      success: true,
      data: exportData,
      message: 'Patient data exported (PH DPA compliance)',
    }, {
      headers: {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="patient-data-${patientId}-${new Date().toISOString()}.json"`,
      },
    });
  } catch (error: any) {
    console.error('Error exporting patient data:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to export patient data' },
      { status: 500 }
    );
  }
}
