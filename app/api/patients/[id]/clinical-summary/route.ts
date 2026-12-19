import { NextRequest, NextResponse } from 'next/server';
import { patientPrescriptions } from '@/lib/data/prescriptions';
import { labFields, patientLabs } from '@/lib/data/lab-results';
import { getPermissionChecker, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { getClinicPatient } from '@/lib/data/patients';
import { patientVisits, pickFields } from '@/lib/data/visits';

/**
 * What a clinician needs beside a note they are writing: who the patient is (age, sex), what
 * they react to, what they live with, how their last visits went, the medicines they are on
 * and the lab tests still out. Prescriptions and labs are included only for roles that may
 * read them (null otherwise).
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const can = await getPermissionChecker(session);
  if (!can('visits', 'read')) {
    return refuseAccess(session, 'Permission denied: Cannot read visits', 'visits');
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Patient');

    // The visit being edited, so "last visits" means the ones before it.
    const exclude = request.nextUrl.searchParams.get('excludeVisit');

    const record = await getClinicPatient(tenantId, id);
    if (!record) return notFound('Patient');
    const patient: Record<string, unknown> = { _id: record._id };
    for (const f of ['firstName', 'lastName', 'patientCode', 'dateOfBirth', 'sex', 'phone', 'allergies', 'preExistingConditions']) {
      if (record[f] !== undefined) patient[f] = record[f];
    }

    const [visits, prescriptions, labs] = await Promise.all([
      patientVisits(tenantId, id, {
        statusNotIn: ['cancelled', 'draft'],
        excludeId: exclude && isValidId(exclude) ? exclude : undefined,
        limit: 3,
      }).then((rows) => rows.map((v) => pickFields(v, ['visitCode', 'date', 'chiefComplaint', 'diagnoses', 'vitals', 'status']))),
      can('prescriptions', 'read')
        ? patientPrescriptions(tenantId, id, { statuses: ['active', 'partially-dispensed'], limit: 5 }).then((rows) =>
            rows.map((rx) => ({
              _id: rx._id,
              prescriptionCode: rx.prescriptionCode,
              issuedAt: rx.issuedAt,
              status: rx.status,
              medications: rx.medications.map((m) =>
                Object.fromEntries(['name', 'dose', 'frequency'].filter((k) => m[k] !== undefined).map((k) => [k, m[k]]))
              ),
            }))
          )
        : null,
      can('lab-results', 'read')
        ? patientLabs(tenantId, id, { statuses: ['ordered', 'in-progress', 'completed'], limit: 5 }).then((rows) =>
            rows.map((l) => labFields(l, ['requestCode', 'orderDate', 'status'], ['testType']))
          )
        : null,
    ]);

    return NextResponse.json({ success: true, data: { patient, visits, prescriptions, labs } });
  } catch (error) {
    console.error('Error loading clinical summary:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the patient summary' }, { status: 500 });
  }
}
