import { NextRequest, NextResponse, after } from 'next/server';
import { patientPrescriptionCounts, patientPrescriptions } from '@/lib/data/prescriptions';
import { labFields, patientLabCounts, patientLabs } from '@/lib/data/lab-results';
import { patientBillingSummary } from '@/lib/data/invoices';
import { getPermissionChecker, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeInTz } from '@/lib/tz';
import { logDataAccess } from '@/lib/audit';
import { getClinicPatient } from '@/lib/data/patients';
import { patientAppointmentsSummary } from '@/lib/data/appointments';
import { countPatientVisits, patientVisits, pickFields, populateVisits } from '@/lib/data/visits';

/** Newest items per module shown on the patient page; totals are counted in full. */
const RECENT = 25;
/** Earlier visits feeding the vital-sign trends. */
const VITALS_HISTORY = 12;

/**
 * One patient's record for the patient page: the demographics (file contents left out), and per
 * module the newest items plus true totals, each only for roles that may read that module (null
 * otherwise). Billing figures are summed in the database across every invoice, not a page of them.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const can = await getPermissionChecker(session);
  if (!can('patients', 'read')) {
    return refuseAccess(session, 'Permission denied: Cannot read patients', 'patients');
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Patient');

    // Only this clinic's files, without their contents.
    const patient = (await getClinicPatient(tenantId, id)) as Record<string, unknown> | null;
    if (!patient) return notFound('Patient');

    const attachments = ((patient.attachments ?? []) as { _id: unknown; filename?: string; contentType?: string; size?: number; uploadDate?: Date; notes?: string }[]).map((a) => ({
      _id: String(a._id),
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
      uploadDate: a.uploadDate,
      notes: a.notes,
    }));
    delete patient.attachments;
    delete patient.password;

    const tz = await getTenantTimezone(tenantId);
    const { start: todayStart } = dayRangeInTz(new Date(), tz);

    const [visits, appointments, prescriptions, labs, billing] = await Promise.all([
      can('visits', 'read')
        ? Promise.all([
            patientVisits(tenantId, id, { limit: RECENT })
              .then((rows) => populateVisits(tenantId, rows.map((v) => pickFields(v, ['visitCode', 'date', 'visitType', 'chiefComplaint', 'diagnoses', 'status', 'provider'])), { providerFields: ['name'] })),
            countPatientVisits(tenantId, id),
            patientVisits(tenantId, id, { statusNotIn: ['cancelled', 'draft'], withVitals: true, limit: VITALS_HISTORY })
              .then((rows) => rows.map((v) => pickFields(v, ['visitCode', 'date', 'vitals']))),
          ]).then(([items, total, vitals]) => ({ items, total, vitals: [...vitals].reverse() }))
        : null,
      can('appointments', 'read')
        ? patientAppointmentsSummary(tenantId, id, { recent: RECENT, from: todayStart })
        : null,
      can('prescriptions', 'read')
        ? Promise.all([
            patientPrescriptions(tenantId, id, { limit: RECENT }).then((rows) =>
              rows.map((rx) => ({
                _id: rx._id,
                prescriptionCode: rx.prescriptionCode,
                issuedAt: rx.issuedAt,
                status: rx.status,
                medications: rx.medications.map((m) => ({ name: m.name })),
                ...(rx.visit ? { visit: rx.visit } : {}),
              }))
            ),
            patientPrescriptionCounts(tenantId, id),
          ]).then(([items, counts]) => ({ items, total: counts.total, waiting: counts.waiting }))
        : null,
      can('lab-results', 'read')
        ? Promise.all([
            patientLabs(tenantId, id, { limit: RECENT }).then((rows) =>
              rows.map((l) => labFields(l, ['requestCode', 'orderDate', 'resultDate', 'status'], ['testType', 'urgency']))
            ),
            patientLabCounts(tenantId, id),
          ]).then(([items, counts]) => ({ items, ...counts }))
        : null,
      can('invoices', 'read')
        ? patientBillingSummary(tenantId, id, RECENT)
        : null,
    ]);

    const ec = patient.emergencyContact as { name?: string; phone?: string } | undefined;
    const missing = [
      !patient.phone && 'phone number',
      !(ec?.name && ec?.phone) && 'emergency contact',
      !((patient.allergies as unknown[] | undefined)?.length) && 'allergies',
    ].filter(Boolean) as string[];

    after(() => logDataAccess(session.userId, session.email ?? '', session.role ?? '', 'patient', id, id, request.headers.get('x-forwarded-for')?.split(',')[0]?.trim(), request.headers.get('user-agent') ?? undefined, request.nextUrl.pathname, tenantId));

    return NextResponse.json({
      success: true,
      data: { patient: { ...patient, attachments }, visits, appointments, prescriptions, labs, billing, missing },
    });
  } catch (error) {
    console.error('Error loading patient record:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the patient record' }, { status: 500 });
  }
}
