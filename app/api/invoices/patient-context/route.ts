import { NextRequest, NextResponse } from 'next/server';
import { membershipOfPatient } from '@/lib/data/memberships';
import { getClinicPatient } from '@/lib/data/patients';
import { patientVisits, populateVisits } from '@/lib/data/visits';
import { invoicesForVisits, lastInsuranceOf, patientOpenInvoices } from '@/lib/data/invoices';
import { billingDiscount, membershipState } from '@/lib/memberships';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';

const VISIT_WINDOW_DAYS = 120;

/**
 * GET /api/invoices/patient-context?patientId=
 * What billing needs to know about one patient while writing an invoice: discount eligibility
 * (and birth date, for the senior discount), their loyalty membership and the discount it gives
 * while in date, balances still open on earlier invoices, and their
 * recent visits with the invoice each one already has. Visit fields are limited to code, date,
 * type and doctor: nothing clinical.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'invoices', 'write');
  if (permissionCheck) return permissionCheck;

  const patientId = request.nextUrl.searchParams.get('patientId') || '';
  if (!isValidId(patientId)) return notFound('Patient');

  try {
    const record = await getClinicPatient(tenantId, patientId);
    if (!record) return notFound('Patient');
    const patient: Record<string, unknown> = { _id: record._id };
    for (const f of ['firstName', 'lastName', 'patientCode', 'phone', 'dateOfBirth', 'discountEligibility'] as const) {
      if (record[f] !== undefined) patient[f] = record[f];
    }
    const philHealth = (record.identifiers as { philHealth?: string } | undefined)?.philHealth;
    if (philHealth) patient.identifiers = { philHealth };

    const since = new Date(Date.now() - VISIT_WINDOW_DAYS * 86_400_000);
    const [openInvoices, visits, membership] = await Promise.all([
      patientOpenInvoices(tenantId, patientId, 20).then((rows) =>
        rows.map((r) => ({ _id: r._id, invoiceNumber: r.invoiceNumber, createdAt: r.createdAt, outstandingBalance: r.outstandingBalance ?? undefined, status: r.status }))
      ),
      patientVisits(tenantId, patientId, { onOrAfter: since, statusNotIn: ['cancelled'], limit: 10 }).then((docs) =>
        populateVisits(tenantId, docs, { providerFields: ['name'] })
      ),
      membershipOfPatient(tenantId, patientId),
    ]);
    // The loyalty membership's discount, offered on the form while the membership is in date.
    const memberDiscount = membership ? billingDiscount(membership) : null;

    const billed = await invoicesForVisits(tenantId, visits.map((v) => v._id));
    const invoiceFor = new Map([...billed].map(([visit, b]) => [visit, { _id: b.id, invoiceNumber: b.invoiceNumber }]));

    // The HMO card used last, so the cashier doesn't retype the member ID every visit.
    const lastClaim = await lastInsuranceOf(tenantId, patientId);

    return NextResponse.json({
      success: true,
      data: {
        patient,
        membership: membership
          ? {
              _id: membership.id,
              membershipNumber: membership.membershipNumber,
              tier: membership.tier,
              state: membershipState(membership),
              discountPercentage: memberDiscount,
              points: membership.points,
            }
          : null,
        openInvoices,
        openBalance: Math.round(openInvoices.reduce((s: number, i: any) => s + (i.outstandingBalance || 0), 0) * 100) / 100,
        lastInsurance: lastClaim
          ? {
              hmo: lastClaim.hmo ?? null,
              provider: lastClaim.provider ?? '',
              memberId: lastClaim.memberId ?? '',
              policyNumber: lastClaim.policyNumber ?? '',
            }
          : null,
        visits: visits.map((v: any) => ({
          _id: String(v._id),
          visitCode: v.visitCode,
          date: v.date,
          visitType: v.visitType,
          status: v.status,
          doctor: v.provider?.name ?? null,
          invoice: invoiceFor.get(String(v._id)) ?? null,
        })),
      },
    });
  } catch (error) {
    console.error('Error loading invoice patient context:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the patient’s billing details' }, { status: 500 });
  }
}
