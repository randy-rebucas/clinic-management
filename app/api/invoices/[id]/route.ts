import { NextRequest, NextResponse, after } from 'next/server';
import { logRecordOpened } from '@/lib/audit';
import { z } from 'zod';
import { visitExists } from '@/lib/data/visits';
import { getDoctorRow } from '@/lib/data/doctors';
import { AFTER_WRITE, getInvoice, invoiceDocs, openBalanceOf, populateInvoices, updateInvoice, type InvoiceFields } from '@/lib/data/invoices';
import { requirePermission } from '@/app/lib/auth-helpers';
import { getSettings } from '@/lib/settings';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, roundMoney } from '@/lib/api/validate';
import { invoiceEditableSchema, computeInvoiceTotals, deriveStatus, statutoryDiscountProblem, taxProfileOf } from '../_lib/totals';
import { resolveInsurance } from '../_lib/insurance';
import { claimHold } from '@/lib/data/hmo-claims';
import { announceInvoicePaid } from '@/lib/invoice-payments';
import { resolvePhilhealth, capBenefit, grossOf } from '../_lib/philhealth';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Check permission to read invoices
  const permissionCheck = await requirePermission(session, 'invoices', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;

    if (!isValidId(id)) {
      return NextResponse.json(
        { success: false, error: 'Invalid invoice ID' },
        { status: 400 }
      );
    }

    const invoiceData: any = await getInvoice(tenantId, id, {
      patientFields: ['firstName', 'lastName', 'patientCode', 'phone', 'dateOfBirth'],
      visitFields: ['visitCode', 'date', 'visitType'],
      doctorFields: ['firstName', 'lastName'],
      creatorFields: ['name'],
      processedBy: true,
      services: true,
    });

    if (!invoiceData) {
      return notFound('Invoice');
    }

    // What else this patient still owes, so the cashier can collect it in the same visit.
    if (invoiceData.patient?._id) {
      invoiceData.patientOtherOpen = await openBalanceOf(tenantId, invoiceData.patient._id, invoiceData._id);
    }

    after(() =>
      logRecordOpened({ session, tenantId, resource: 'invoice', resourceId: id, patientId: invoiceData.patient?._id, request })
    );
    return NextResponse.json({ success: true, data: invoiceData });
  } catch (error: any) {
    console.error('Error fetching invoice:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch invoice' },
      { status: 500 }
    );
  }
}

const updateInvoiceSchema = invoiceEditableSchema.partial().extend({
  // Status is derived from payments; the only manual transition is marking an invoice refunded.
  status: z.enum(['unpaid', 'partial', 'paid', 'refunded']).optional(),
});

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Check permission to update invoices
  const permissionCheck = await requirePermission(session, 'invoices', 'update');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) {
      return NextResponse.json({ success: false, error: 'Invalid invoice ID' }, { status: 400 });
    }

    const parsed = await parseBody(request, updateInvoiceSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    const current: any = await getInvoice(tenantId, id);
    if (!current) {
      return notFound('Invoice');
    }

    if (current.status === 'refunded') {
      return NextResponse.json({ success: false, error: 'Refunded invoices cannot be modified' }, { status: 409 });
    }

    if (
      body.visit &&
      !(await visitExists(tenantId, body.visit, { patientId: String(current.patient) }))
    ) {
      return NextResponse.json({ success: false, error: 'That visit is not one of this patient’s visits.' }, { status: 400 });
    }
    if (body.professionalFeeDoctor && !(await getDoctorRow(tenantId, body.professionalFeeDoctor))) {
      return NextResponse.json({ success: false, error: 'Invalid doctor selected' }, { status: 400 });
    }

    const $set: InvoiceFields = {};
    if (body.professionalFeeType !== undefined) $set.professionalFeeType = body.professionalFeeType;
    if (body.professionalFeeNotes !== undefined) $set.professionalFeeNotes = body.professionalFeeNotes;
    if (body.insurance !== undefined) {
      // Once sent in a transmittal the claim is the payer's record; it changes through the transmittal.
      if (current.insurance?.batch) {
        return NextResponse.json({ success: false, error: 'This claim has been sent to the HMO in a transmittal. Change it there.' }, { status: 409 });
      }
      const insurance = await resolveInsurance(tenantId, body.insurance);
      if (!insurance.ok) return NextResponse.json({ success: false, error: insurance.error }, { status: 400 });
      $set.insurance = insurance.value ?? null;
    }
    if (body.visit !== undefined) $set.visit = body.visit;
    if (body.professionalFeeDoctor !== undefined) $set.professionalFeeDoctor = body.professionalFeeDoctor;

    const totalPaid = roundMoney(
      (current.payments || []).reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0)
    );
    let total = Number(current.total) || 0;

    const moneyChanged =
      body.items !== undefined ||
      body.discounts !== undefined ||
      body.professionalFee !== undefined ||
      body.tax !== undefined ||
      body.philhealth !== undefined;

    // A filed PhilHealth claim is PhilHealth's record now; the bill it was filed for stays put.
    if (moneyChanged && current.philhealth && current.philhealth.status !== 'draft' && current.philhealth.status !== 'returned') {
      return NextResponse.json(
        { success: false, error: 'This bill’s PhilHealth claim has been filed, so its amounts can’t change. Change it on the PhilHealth page if it’s returned.' },
        { status: 409 }
      );
    }

    // A claim waiting in an HMO transmittal was sent for this bill as it stands.
    if (moneyChanged || body.status === 'refunded') {
      const hold = await claimHold(tenantId, current, moneyChanged ? 'change' : 'refund');
      if (hold) return NextResponse.json({ success: false, error: hold }, { status: 409 });
    }
    // A filed PhilHealth claim is waiting on PhilHealth's answer for this bill.
    if (body.status === 'refunded' && current.philhealth?.status === 'filed') {
      return NextResponse.json(
        { success: false, error: 'This bill’s PhilHealth claim has been filed. Record PhilHealth’s answer on the PhilHealth page first (paid, returned or denied), then refund it.' },
        { status: 409 }
      );
    }

    if (moneyChanged) {
      // An issued BIR invoice is a filed document: corrections go on a new invoice, not over it.
      if (current.bir?.serialNo) {
        return NextResponse.json(
          { success: false, error: `Sales invoice ${current.bir.serialNo} has been issued, so its amounts can’t change. Refund it and bill again.` },
          { status: 409 }
        );
      }
      const settings = await getSettings(tenantId);
      // Invoices made under BIR rules keep them; older ones keep the flat rate they were made with.
      const taxProfile = current.taxBreakdown ? taxProfileOf(settings.birSettings) : undefined;
      const discounts = body.discounts ?? (current.discounts || []).map((d: any) => ({
        type: d.type,
        reason: d.reason,
        idNumber: d.idNumber,
        percentage: d.percentage,
        amount: d.amount,
      }));
      const discountProblem = taxProfile ? statutoryDiscountProblem(discounts) : null;
      if (discountProblem) return NextResponse.json({ success: false, error: discountProblem }, { status: 400 });
      const items = body.items ?? (current.items || []).map((i: any) => ({
          serviceId: i.serviceId ? String(i.serviceId) : undefined,
          code: i.code,
          description: i.description,
          category: i.category,
          quantity: Number(i.quantity) || 1,
          unitPrice: Math.max(0, Number(i.unitPrice) || 0),
          vatClass: i.vatClass,
        }));
      const professionalFee = body.professionalFee ?? current.professionalFee ?? 0;

      // The PhilHealth benefit follows the bill: priced again from its case rate, or taken off.
      const phInput =
        body.philhealth === null
          ? null
          : body.philhealth ??
            (current.philhealth?.caseRate
              ? {
                  pin: current.philhealth.pin,
                  relationship: current.philhealth.relationship,
                  memberName: current.philhealth.memberName,
                  caseRate: String(current.philhealth.caseRate),
                  servedOn: current.philhealth.servedOn,
                }
              : null);
      const philhealth = phInput ? await resolvePhilhealth(tenantId, phInput, grossOf(items, professionalFee)) : null;
      if (philhealth && !philhealth.ok) return NextResponse.json({ success: false, error: philhealth.error }, { status: 400 });

      const totals = computeInvoiceTotals({
        items,
        discounts,
        professionalFee,
        tax: body.tax ?? current.tax ?? 0,
        taxRate: settings.billingSettings?.taxRate,
        appliedBy: session.userId,
        taxProfile,
        payerDeduction: philhealth?.ok ? philhealth.benefit : 0,
      });
      total = totals.total;
      if (philhealth?.ok) {
        // A returned claim being corrected keeps its history and goes back to be filed again.
        const keep =
          current.philhealth && current.philhealth.status === 'returned'
            ? { claimNumber: current.philhealth.claimNumber, note: current.philhealth.note, returnedAt: current.philhealth.returnedAt }
            : current.philhealth?.status === 'draft' && current.philhealth.returnedAt
              ? { claimNumber: current.philhealth.claimNumber, note: current.philhealth.note, returnedAt: current.philhealth.returnedAt }
              : {};
        $set.philhealth = { ...capBenefit(philhealth.value, totals.total), ...keep };
      } else if (body.philhealth === null) $set.philhealth = null;
      Object.assign($set, {
        items: totals.items,
        discounts: totals.discounts,
        subtotal: totals.subtotal,
        professionalFee: totals.professionalFee,
        tax: totals.tax,
        total: totals.total,
      });
      $set.taxBreakdown = totals.breakdown ?? null;
    }

    const derived = deriveStatus(total, totalPaid);
    if (body.status === 'refunded') {
      $set.status = 'refunded';
    } else {
      if (body.status && body.status !== derived) {
        return NextResponse.json(
          {
            success: false,
            error: 'Invoice status is determined by its payments. Record a payment to change it.',
          },
          { status: 400 }
        );
      }
      $set.status = derived;
    }
    $set.totalPaid = totalPaid;
    $set.outstandingBalance = roundMoney(total - totalPaid);

    // Optimistic concurrency: fail if a payment or edit landed since we read the invoice.
    const row = await updateInvoice(tenantId, id, $set, { unchangedSince: current.updatedAt });

    if (!row) {
      return NextResponse.json(
        { success: false, error: 'Invoice was modified by someone else. Please reload and try again.' },
        { status: 409 }
      );
    }
    const [invoice] = await invoiceDocs([row]);
    // Lowering the total to what's already paid settles the invoice without a payment.
    if (current.status !== 'paid' && invoice.status === 'paid') announceInvoicePaid(invoice);
    await populateInvoices(tenantId, [invoice], AFTER_WRITE);

    return NextResponse.json({ success: true, data: invoice });
  } catch (error: any) {
    console.error('Error updating invoice:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update invoice' },
      { status: 500 }
    );
  }
}
