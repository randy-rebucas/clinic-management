import 'server-only';
import { after } from 'next/server';
import { roundMoney } from '@/lib/invoice-totals';
import { addInvoicePayments, invoiceDocs, PAYMENT_EPSILON, type InvoiceColumns, type InvoiceDoc } from '@/lib/data/invoices';
import type { INVOICE_PAYMENT_METHODS } from '@/lib/db/schema';

type InvoicePaymentMethod = (typeof INVOICE_PAYMENT_METHODS)[number];

export { PAYMENT_EPSILON };

export interface NewPayment {
  method: InvoicePaymentMethod;
  amount: number;
  date?: Date;
  receiptNo?: string;
  referenceNo?: string;
  notes?: string;
  processedBy?: unknown;
  /** The PaymentAccount an online payment went into. */
  accountId?: unknown;
}

export type RecordResult =
  | { ok: true; invoice: InvoiceDoc }
  | { ok: false; status: number; error: string; alreadyRecorded?: true };

/**
 * Add payments to an invoice in one transaction: the outstanding-balance guard, the new payment
 * rows, and the recomputed totals and status, with the invoice row held so concurrent payments
 * (a cashier, an HMO remittance, an online payment) can never overpay it. Several payments land
 * together or not at all. Returns the invoice with its children (unpopulated).
 */
export async function recordInvoicePayments(opts: {
  tenantId: unknown;
  invoiceId: unknown;
  payments: NewPayment[];
  /** Extra fields set in the same write (e.g. the insurance claim's status). */
  alsoSet?: InvoiceColumns;
  /** Record only while the PhilHealth claim is still in this status (409 otherwise). */
  expectPhilhealthStatus?: InvoiceColumns['philhealthStatus'];
}): Promise<RecordResult> {
  const payments = opts.payments
    .map((p) => ({ ...p, amount: roundMoney(p.amount) }))
    .filter((p) => p.amount > 0);
  if (!payments.length) return { ok: false, status: 400, error: 'Nothing to record' };

  const result = await addInvoicePayments(String(opts.tenantId), String(opts.invoiceId), payments, opts.alsoSet, undefined, {
    philhealthStatus: opts.expectPhilhealthStatus,
  });
  if (!result.ok) return result;
  const [invoice] = await invoiceDocs([result.row]);
  if (result.before !== 'paid' && invoice.status === 'paid') announceInvoicePaid(invoice);
  return { ok: true, invoice };
}

/** Sends `invoice.paid` after the response. Call it whenever an invoice becomes paid, by payment or otherwise. */
export function announceInvoicePaid(invoice: Record<string, any>) {
  const paid = { ...invoice };
  const send = () =>
    import('@/lib/webhook-events')
      .then(({ onInvoicePaid }) => onInvoicePaid(paid))
      .catch((error) => console.error('[webhooks] invoice.paid:', error));
  try {
    after(send);
  } catch {
    void send();
  }
}
