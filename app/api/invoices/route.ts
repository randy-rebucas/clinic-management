import { NextRequest, NextResponse } from 'next/server';
import { visitExists } from '@/lib/data/visits';
import { getDoctorRow } from '@/lib/data/doctors';
import { clinicPatientExists } from '@/lib/data/patients';
import {
  AFTER_WRITE,
  createInvoice,
  invoiceDocs,
  listInvoicePage,
  listInvoices,
  populateInvoices,
  type InvoiceListQuery,
  type InvoicePhilhealthInput,
} from '@/lib/data/invoices';
import { requirePermission } from '@/app/lib/auth-helpers';
import { getSettings } from '@/lib/settings';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId, asString } from '@/lib/api/validate';
import { INVOICE_STATUSES, OPEN_STATUSES, agingRange, isAgingKey, type InvoiceStatus } from '@/lib/invoices';
import { invoiceEditableSchema, computeInvoiceTotals, statutoryDiscountProblem, taxProfileOf } from './_lib/totals';
import { resolveInsurance } from './_lib/insurance';
import { resolvePhilhealth, capBenefit, grossOf } from './_lib/philhealth';
import { announceInvoicePaid } from '@/lib/invoice-payments';

const MAX_RESULTS = 1000;

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Check permission to read invoices
  const permissionCheck = await requirePermission(session, 'invoices', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const patientId = asString(searchParams.get('patientId'));
    const visitId = asString(searchParams.get('visitId'));
    const status = asString(searchParams.get('status'));
    const aging = asString(searchParams.get('aging'));
    const search = (asString(searchParams.get('search')) || '').trim().slice(0, 100);
    const pageParam = searchParams.get('page');
    const page = Math.max(parseInt(pageParam || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '', 10) || 20, 1), 100);

    const q: InvoiceListQuery = {};
    if (patientId) {
      if (!isValidId(patientId)) return NextResponse.json({ success: true, data: [] });
      q.patientId = patientId;
    }
    if (visitId) {
      if (!isValidId(visitId)) return NextResponse.json({ success: true, data: [] });
      q.visitId = visitId;
    }
    // "open" = a balance still to collect (unpaid or part paid); otherwise one known status.
    if (status === 'open') {
      q.statuses = OPEN_STATUSES;
    } else if (status && (INVOICE_STATUSES as string[]).includes(status)) {
      q.statuses = [status as InvoiceStatus];
    }
    // Aging buckets only make sense for balances still open.
    if (isAgingKey(aging)) {
      if (!q.statuses) q.statuses = OPEN_STATUSES;
      const range = agingRange(aging);
      q.createdUpTo = range.$lte;
      q.createdAfter = range.$gt;
    }
    if (search) q.search = search;

    // Paged when `page` is passed (the invoices list): list fields only, newest first.
    if (pageParam) {
      const { rows, total } = await listInvoicePage(tenantId, q, { limit, offset: (page - 1) * limit });
      return NextResponse.json({
        success: true,
        data: rows,
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      });
    }

    const invoices = await listInvoices(tenantId, q, {
      limit: MAX_RESULTS,
      populate: {
        patientFields: ['firstName', 'lastName', 'patientCode', 'email', 'phone'],
        visitFields: ['visitCode', 'date'],
        doctorFields: ['firstName', 'lastName'],
        creatorFields: ['name', 'email'],
      },
    });

    return NextResponse.json({ success: true, data: invoices });
  } catch (error: any) {
    console.error('Error fetching invoices:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch invoices' },
      { status: 500 }
    );
  }
}

const createInvoiceSchema = invoiceEditableSchema.extend({
  patient: zObjectId,
});

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Check permission to write/create invoices
  const permissionCheck = await requirePermission(session, 'invoices', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const parsed = await parseBody(request, createInvoiceSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    const patient = await clinicPatientExists(tenantId, body.patient);
    if (!patient) {
      return NextResponse.json(
        { success: false, error: 'Invalid patient selected. Please select a patient from this clinic.' },
        { status: 400 }
      );
    }
    // The visit must be this patient's, so an invoice never links someone else's visit.
    if (
      body.visit &&
      !(await visitExists(tenantId, body.visit, { patientId: body.patient }))
    ) {
      return NextResponse.json({ success: false, error: 'That visit is not one of this patient’s visits.' }, { status: 400 });
    }
    if (body.professionalFeeDoctor && !(await getDoctorRow(tenantId, body.professionalFeeDoctor))) {
      return NextResponse.json({ success: false, error: 'Invalid doctor selected' }, { status: 400 });
    }

    const insurance = await resolveInsurance(tenantId, body.insurance);
    if (!insurance.ok) return NextResponse.json({ success: false, error: insurance.error }, { status: 400 });

    const settings = await getSettings(tenantId);
    const invoicePrefix = String(settings.billingSettings?.invoicePrefix || 'INV').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 10) || 'INV';

    const taxProfile = taxProfileOf(settings.birSettings);
    const discountProblem = taxProfile ? statutoryDiscountProblem(body.discounts) : null;
    if (discountProblem) return NextResponse.json({ success: false, error: discountProblem }, { status: 400 });

    const philhealth = body.philhealth ? await resolvePhilhealth(tenantId, body.philhealth, grossOf(body.items, body.professionalFee)) : null;
    if (philhealth && !philhealth.ok) return NextResponse.json({ success: false, error: philhealth.error }, { status: 400 });

    const totals = computeInvoiceTotals({
      items: body.items,
      discounts: body.discounts,
      professionalFee: body.professionalFee,
      tax: body.tax,
      taxRate: settings.billingSettings?.taxRate,
      appliedBy: session.userId,
      taxProfile,
      payerDeduction: philhealth?.ok ? philhealth.benefit : 0,
    });

    const row = await createInvoice(tenantId, invoicePrefix, {
      patient: body.patient,
      visit: body.visit || undefined,
      items: totals.items,
      subtotal: totals.subtotal,
      professionalFee: totals.professionalFee,
      professionalFeeDoctor: body.professionalFeeDoctor || undefined,
      professionalFeeType: body.professionalFeeType,
      professionalFeeNotes: body.professionalFeeNotes,
      discounts: totals.discounts,
      tax: totals.tax,
      total: totals.total,
      ...(totals.breakdown ? { taxBreakdown: totals.breakdown } : {}),
      ...(insurance.value ? { insurance: insurance.value } : {}),
      ...(philhealth?.ok ? { philhealth: capBenefit(philhealth.value, totals.total) as InvoicePhilhealthInput } : {}),
      totalPaid: 0,
      outstandingBalance: totals.total,
      status: totals.total > 0 ? 'unpaid' : 'paid',
      createdBy: session.userId,
    });
    const [invoice] = await invoiceDocs([row]);
    if (invoice.status === 'paid') announceInvoicePaid(invoice); // a ₱0 bill is paid as it's made
    await populateInvoices(tenantId, [invoice], AFTER_WRITE);

    return NextResponse.json({ success: true, data: invoice }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating invoice:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create invoice' },
      { status: 500 }
    );
  }
}
