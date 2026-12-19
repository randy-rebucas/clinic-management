/**
 * PlatformInvoice constants and types, without Mongoose: shared by the Postgres data layer, the routes and
 * models/PlatformInvoice.ts (kept for the Mongo scripts until the cutover copy).
 */

import type { BillingIssuer } from '@/lib/platform-config-schema';

/**
 * A BIR sales invoice from the platform (DevCom Digital) to a clinic for one subscription
 * payment (lib/platform-invoice.ts). One per order. Never deleted: a refunded payment's invoice
 * is marked cancelled and keeps its serial.
 *
 * status: pending (claimed, no serial yet), held (waiting for the issuer details or a new serial
 * range in Platform → Configuration), issued, cancelled.
 */
export type PlatformInvoiceStatus = 'pending' | 'held' | 'issued' | 'cancelled';

export interface PlatformInvoiceBuyer {
  registeredName: string;
  tin: string;
  address: string;
  email: string;
}

export interface IPlatformInvoice {
  orderId: string;
  tenantId: string;
  transactionId?: string;
  serialNo?: string;
  status: PlatformInvoiceStatus;
  heldReason?: string;
  lockAt?: Date;
  plan: string;
  billingCycle: 'monthly' | 'yearly';
  /** Months bought when not a plain month or year (rep sponsorship). */
  months?: number;
  /** For a rep-sponsored payment: the clinic the rep paid for (the rep is the buyer). */
  sponsoredClinic?: string;
  /** The paid-until date the payment brought the clinic to, at activation. */
  paidThrough?: Date;
  paidAt: Date;
  amount: number;
  currency: string;
  vatableSales: number;
  vatAmount: number;
  /** The issuer's details as they were at issue; later edits never change a past invoice. */
  seller?: BillingIssuer;
  buyer?: PlatformInvoiceBuyer;
  issuedAt?: Date;
  cancelledAt?: Date;
  cancelledReason?: string;
  emailedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
