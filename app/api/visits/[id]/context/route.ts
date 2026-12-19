import { NextRequest, NextResponse } from 'next/server';
import { labFields, labsOfVisit } from '@/lib/data/lab-results';
import { invoiceForVisit } from '@/lib/data/invoices';
import { entryForVisit } from '@/lib/data/queue';
import { getVisitRow, patientVisits, pickFields, visitOrderLinks } from '@/lib/data/visits';
import { prescriptionsOfVisit } from '@/lib/data/prescriptions';
import { getPermissionChecker, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';

/** How many earlier visits feed the vital-sign trends (plus this one). */
const HISTORY = 7;

/**
 * What surrounds one visit: the patient's earlier vital signs, and the prescriptions, lab
 * tests and invoice that came out of it. Orders are found by their `visit` link as well as the
 * visit's own arrays, because the automations only set the former. Each block is returned only
 * when the user may read that module (null otherwise).
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const can = await getPermissionChecker(session);
  if (!can('visits', 'read')) {
    return refuseAccess(session, 'Permission denied: Cannot read visits', 'visits');
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Visit');

    const row = await getVisitRow(tenantId, id);
    if (!row) return notFound('Visit');
    const links = await visitOrderLinks(row.id);
    const visit = { _id: row.id, patient: row.patientId, date: row.date, status: row.status, prescriptions: links.prescriptions, labsOrdered: links.labs };

    const [history, prescriptions, labs, invoice, queue] = await Promise.all([
      patientVisits(tenantId, visit.patient, {
        excludeId: visit._id,
        onOrBefore: visit.date,
        statusNotIn: ['cancelled'],
        withVitals: true,
        limit: HISTORY,
      }).then((rows) => rows.map((v) => pickFields(v, ['visitCode', 'date', 'vitals']))),
      can('prescriptions', 'read')
        ? prescriptionsOfVisit(tenantId, visit._id, { alsoIds: visit.prescriptions, limit: 10 }).then((rows) =>
            rows.map((rx) => ({
              _id: rx._id,
              prescriptionCode: rx.prescriptionCode,
              issuedAt: rx.issuedAt,
              status: rx.status,
              medications: rx.medications.map((m) => ({ name: m.name })),
            }))
          )
        : null,
      can('lab-results', 'read')
        ? labsOfVisit(tenantId, visit._id, { alsoIds: visit.labsOrdered, limit: 20 }).then((rows) =>
            rows.map((l) => labFields(l, ['requestCode', 'orderDate', 'status'], ['testType', 'urgency']))
          )
        : null,
      can('invoices', 'read')
        ? invoiceForVisit(tenantId, visit._id).then((i) =>
            i
              ? Object.fromEntries(
                  Object.entries({
                    _id: i.id,
                    invoiceNumber: i.invoiceNumber,
                    status: i.status,
                    total: i.total,
                    outstandingBalance: i.outstandingBalance,
                    createdAt: i.createdAt,
                  }).filter(([, v]) => v !== null && v !== undefined)
                )
              : null
          )
        : null,
      // The patient's queue entry for this visit, while the visit is still being written: in
      // consult (can be sent to the lab from here) or away. It is the entry linked to this visit
      // (set when the patient was sent out), or one not yet linked that was queued in the hours
      // before this visit began; an older visit left open never picks up today's entry.
      can('queue', 'read') && (visit.status === 'open' || visit.status === 'draft')
        ? entryForVisit(tenantId, {
            patientId: String(visit.patient),
            visitId: String(visit._id),
            from: new Date(new Date(visit.date ?? Date.now()).getTime() - 16 * 3_600_000),
            to: new Date(new Date(visit.date ?? Date.now()).getTime() + 3_600_000),
          })
        : null,
    ]);

    return NextResponse.json({
      success: true,
      data: {
        // Oldest first, so trends read left to right.
        history: [...history].reverse(),
        prescriptions,
        labs,
        invoice: invoice ?? null,
        queue: queue ?? null,
        access: { prescriptions: prescriptions !== null, labs: labs !== null, invoices: can('invoices', 'read') },
      },
    });
  } catch (error) {
    console.error('Error loading visit context:', error);
    return NextResponse.json({ success: false, error: 'Failed to load visit context' }, { status: 500 });
  }
}
