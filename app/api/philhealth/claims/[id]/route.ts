import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { inArray } from 'drizzle-orm';
import { invoices } from '@/lib/db/schema';
import { getInvoiceRow, philhealthOf, setInvoiceColumns } from '@/lib/data/invoices';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zShortText, roundMoney } from '@/lib/api/validate';
import { createAuditLog } from '@/lib/audit';
import { recordInvoicePayments, PAYMENT_EPSILON } from '@/lib/invoice-payments';
import { paidStatusFor } from '@/lib/philhealth';

const notFuture = (d: Date) => d.getTime() <= Date.now() + 86_400_000;

const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('file'), claimNumber: zShortText.optional(), filedAt: z.coerce.date().refine(notFuture, 'Not in the future').optional() }),
  z.object({
    action: z.literal('pay'),
    amount: z.number().finite().min(0).max(100_000_000),
    withheld: z.number().finite().min(0).max(100_000_000).default(0),
    date: z.coerce.date().refine(notFuture, 'A payment can’t be dated in the future'),
    reference: zShortText.optional(),
  }),
  z.object({
    action: z.literal('return'),
    note: z.string().trim().min(1, 'Say why PhilHealth returned it.').max(1000),
    returnedAt: z.coerce.date().refine(notFuture, 'Not in the future').optional(),
  }),
  z.object({ action: z.literal('deny'), note: z.string().trim().max(1000).optional() }),
]);

/**
 * PUT { action } on the PhilHealth claim of invoice :id.
 *  file: filed through eClaims (with the claim series number, when known).
 *  pay: PhilHealth paid; the payment and any tax withheld post to the invoice. Less than the
 *       claim makes it part paid: the rest stays on the bill for the patient.
 *  return: returned for correction ("return to hospital"); fix the bill and file again.
 *  deny: refused; the patient owes the benefit amount.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const permissionCheck = await requirePermission(ctx.session, 'invoices', 'write');
  if (permissionCheck) return permissionCheck;
  const { id } = await params;
  if (!isValidId(id)) return notFound('Claim');
  const parsed = await parseBody(request, actionSchema);
  if (isValidationError(parsed)) return parsed;
  const body = parsed.data;

  try {
    const inv = await getInvoiceRow(ctx.tenantId, id);
    const ph = inv ? philhealthOf(inv) : undefined;
    if (!inv || !ph?.status) return notFound('Claim');
    if (inv.status === 'refunded') return NextResponse.json({ success: false, error: 'This bill was refunded.' }, { status: 409 });
    // Each change applies only while the claim is still in the status read here.
    const stillIn = (statuses: string[]) => inArray(invoices.philhealthStatus, statuses as (typeof ph.status)[]);
    const changed = (row: unknown) => (row ? null : refuse('This claim changed while you were saving. Reload and try again.'));
    const audit = (description: string) =>
      createAuditLog({ userId: ctx.session.userId, userEmail: ctx.session.email, userRole: ctx.session.role, tenantId: ctx.tenantId, action: 'update', resource: 'philhealth', resourceId: id, description });
    const refuse = (error: string) => NextResponse.json({ success: false, error }, { status: 409 });

    if (body.action === 'file') {
      if (!['draft', 'returned'].includes(ph.status)) return refuse('This claim has already been filed.');
      const row = await setInvoiceColumns(
        ctx.tenantId,
        id,
        { philhealthStatus: 'filed', philhealthFiledAt: body.filedAt ?? new Date(), ...(body.claimNumber ? { philhealthClaimNumber: body.claimNumber } : {}) },
        stillIn(['draft', 'returned'])
      );
      const stale = changed(row);
      if (stale) return stale;
      await audit(`Filed the PhilHealth claim on ${inv.invoiceNumber}`);
      return NextResponse.json({ success: true, data: { status: 'filed' } });
    }

    if (body.action === 'pay') {
      if (ph.status !== 'filed') return refuse('Only a filed claim can be paid.');
      const amount = roundMoney(body.amount);
      const withheld = roundMoney(body.withheld);
      if (amount + withheld > ph.amount + PAYMENT_EPSILON) return NextResponse.json({ success: false, error: `That’s more than the claim (${ph.amount.toFixed(2)}).` }, { status: 400 });
      const ref = [ph.claimNumber, body.reference].filter(Boolean).join(' · ') || undefined;
      const status = paidStatusFor(ph.amount, amount, withheld);
      const result = await recordInvoicePayments({
        tenantId: ctx.tenantId,
        invoiceId: id,
        payments: [
          { method: 'philhealth', amount, date: body.date, referenceNo: ref, processedBy: ctx.session.userId, notes: `PhilHealth ${ph.caseRateCode}` },
          { method: 'cwt', amount: withheld, date: body.date, referenceNo: ref, processedBy: ctx.session.userId, notes: 'Withheld by PhilHealth' },
        ],
        alsoSet: { philhealthStatus: status, philhealthPaidAt: body.date, philhealthPaidAmount: amount, philhealthWithheldAmount: withheld },
        expectPhilhealthStatus: 'filed',
      });
      if (!result.ok) return NextResponse.json({ success: false, error: result.error }, { status: result.status });
      await audit(
        status === 'paid'
          ? `Recorded PhilHealth’s payment on ${inv.invoiceNumber}`
          : `Recorded PhilHealth’s payment on ${inv.invoiceNumber}: ${roundMoney(ph.amount - amount - withheld).toFixed(2)} less than claimed, left for the patient`
      );
      return NextResponse.json({ success: true, data: { status } });
    }

    if (body.action === 'return') {
      if (ph.status !== 'filed') return refuse('Only a filed claim can be returned.');
      const row = await setInvoiceColumns(
        ctx.tenantId,
        id,
        { philhealthStatus: 'returned', philhealthNote: body.note, philhealthReturnedAt: body.returnedAt ?? new Date() },
        stillIn(['filed'])
      );
      const stale = changed(row);
      if (stale) return stale;
      await audit(`PhilHealth returned the claim on ${inv.invoiceNumber}`);
      return NextResponse.json({ success: true, data: { status: 'returned' } });
    }

    if (!['filed', 'returned', 'draft'].includes(ph.status)) return refuse('This claim is already settled.');
    const row = await setInvoiceColumns(
      ctx.tenantId,
      id,
      { philhealthStatus: 'denied', philhealthDeniedAt: new Date(), ...(body.note ? { philhealthNote: body.note } : {}) },
      stillIn(['filed', 'returned', 'draft'])
    );
    const stale = changed(row);
    if (stale) return stale;
    await audit(ph.status === 'filed' ? `PhilHealth denied the claim on ${inv.invoiceNumber}` : `Dropped the PhilHealth claim on ${inv.invoiceNumber} without filing it`);
    return NextResponse.json({ success: true, data: { status: 'denied' } });
  } catch (error) {
    console.error('Error updating PhilHealth claim:', error);
    return NextResponse.json({ success: false, error: 'Failed to update the claim' }, { status: 500 });
  }
}
