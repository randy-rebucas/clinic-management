import { NextRequest, NextResponse } from 'next/server';
import { patientPrescriptions } from '@/lib/data/prescriptions';
import { hasPermission, requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getClinicPatientForExport } from '@/lib/data/patients';
import { isHexId } from '@/lib/db/ids';
import { exportPatientVisits } from '@/lib/data/visits';
import { logDataExport } from '@/lib/audit';
import { patientRecordForClinic } from '@/lib/patient-attachments';
import {
  buildFHIRPatient,
  buildFHIREncounter,
  buildFHIRObservations,
  buildFHIRMedicationRequests,
  buildFHIRBundle,
} from '@/lib/fhir';

/**
 * GET /api/patients/[id]/export?format=fhir|json
 *
 * Exports a patient's complete health record.
 * - format=fhir  → FHIR R4 Bundle (default)
 * - format=json  → Raw JSON (legacy, same as compliance export)
 *
 * Requires staff authentication + patients:read permission. Visits and prescriptions are only
 * included for a role that may read them (an accountant exports demographics, not SOAP notes).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'patients', 'read');
  if (permissionCheck) return permissionCheck;

  const { id: rawId } = await params;
  const id = String(rawId).toLowerCase();
  if (!isHexId(id)) {
    return NextResponse.json({ success: false, error: 'Invalid patient ID' }, { status: 400 });
  }

  const format = request.nextUrl.searchParams.get('format') ?? 'fhir';

  try {
    const stored = (await getClinicPatientForExport(tenantId, id)) as Record<string, any> | null;
    if (!stored) {
      return NextResponse.json({ success: false, error: 'Patient not found' }, { status: 404 });
    }
    // The record is shared by every clinic the patient attends; export only this clinic's side of it.
    const patient = patientRecordForClinic(stored, tenantId);

    const [canVisits, canPrescriptions] = await Promise.all([
      hasPermission(session, 'visits', 'read'),
      hasPermission(session, 'prescriptions', 'read'),
    ]);
    const [visits, prescriptions] = await Promise.all([
      canVisits ? exportPatientVisits(tenantId, id) : [],
      // Oldest first, as the records were stored.
      canPrescriptions ? patientPrescriptions(tenantId, id).then((rows) => rows.reverse()) : [],
    ]);

    // Audit log
    await logDataExport(
      session.userId,
      session.email,
      session.role,
      'patient',
      id,
      request.headers.get('x-forwarded-for') ?? undefined,
      {
        exportType: format === 'fhir' ? 'fhir_r4' : 'json',
        recordCount: { visits: visits.length, prescriptions: prescriptions.length },
      },
      tenantId
    );

    if (format === 'json') {
      return NextResponse.json(
        { exportDate: new Date().toISOString(), patient, visits, prescriptions },
        {
          headers: {
            'Content-Disposition': `attachment; filename="patient-${id}.json"`,
          },
        }
      );
    }

    // Build FHIR R4 Bundle
    const resources: any[] = [buildFHIRPatient(patient)];

    for (const visit of visits) {
      resources.push(buildFHIREncounter(visit));
      resources.push(...buildFHIRObservations(visit));
    }

    for (const rx of prescriptions) {
      resources.push(...buildFHIRMedicationRequests(rx));
    }

    const bundle = buildFHIRBundle(resources);

    return new NextResponse(JSON.stringify(bundle, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/fhir+json',
        'Content-Disposition': `attachment; filename="patient-${id}-fhir-r4.json"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error: any) {
    console.error('Error exporting patient data:', error);
    return NextResponse.json({ success: false, error: 'Failed to export patient data' }, { status: 500 });
  }
}
