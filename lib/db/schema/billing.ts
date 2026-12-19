import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { idPk, idRef } from '../ids';
import { timestamps } from './core';
import { tenants, users } from './tenancy';
import { services, VAT_CLASSES } from './inventory';
import { PAYMENT_PROVIDERS } from '../../payments/providers';
import type { BillingIssuer } from '@/lib/platform-config-schema';
import type { PlatformInvoiceBuyer } from '@/lib/domain/PlatformInvoice';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { visits } from './clinical';
import { patients } from './patients';
import { medicalRepresentatives } from './reps';
import { doctors } from './tenancy';

/**
 * Billing domain: patient invoices (+ items, discounts, payments, pay links, payment claims),
 * HMO directory and claim transmittals, PhilHealth case rates, clinic payment accounts, and the
 * platform side (subscription orders, platform BIR invoices, rep clinic sponsorships).
 * Notes: docs/postgres-migration/billing.md.
 */

const money = (name: string) => numeric(name, { precision: 12, scale: 2, mode: 'number' });
/** Percentages 0–100 (discounts, withholding rates). */
const pct = (name: string) => numeric(name, { precision: 5, scale: 2, mode: 'number' });

// ---------------------------------------------------------------------------------------------
// hmos (models/Hmo.ts)
// ---------------------------------------------------------------------------------------------

export const hmos = pgTable(
  'hmos',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    name: text('name').notNull(),
    kind: text('kind', { enum: ['hmo', 'insurer', 'company'] }).notNull().default('hmo'),
    code: text('code'),
    contactName: text('contact_name'),
    email: text('email'),
    phone: text('phone'),
    address: text('address'),
    paymentTermsDays: integer('payment_terms_days').notNull().default(30),
    withholdingServicesRate: pct('withholding_services_rate').notNull().default(2),
    withholdingProfessionalRate: pct('withholding_professional_rate').notNull().default(10),
    requiresLoa: boolean('requires_loa').notNull().default(true),
    notes: text('notes'),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    // Mongo: unique with collation { locale: 'en', strength: 2 } (case-insensitive).
    uniqueIndex('hmos_tenant_name_uq').on(t.tenantId, sql`lower(${t.name})`),
    index('hmos_tenant_active_idx').on(t.tenantId, t.active),
    check('hmos_kind_chk', sql`${t.kind} in ('hmo', 'insurer', 'company')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// philhealth_case_rates (models/PhilhealthCaseRate.ts)
// ---------------------------------------------------------------------------------------------

export const philhealthCaseRates = pgTable(
  'philhealth_case_rates',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    code: text('code').notNull(), // trim + uppercase app-side
    kind: text('kind', { enum: ['medical', 'procedure', 'package'] }).notNull().default('medical'),
    description: text('description').notNull(),
    amount: money('amount').notNull(),
    hciShare: money('hci_share').notNull().default(0),
    pfShare: money('pf_share').notNull().default(0),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('philhealth_case_rates_tenant_code_uq').on(t.tenantId, t.code),
    index('philhealth_case_rates_tenant_active_idx').on(t.tenantId, t.active),
    check('philhealth_case_rates_kind_chk', sql`${t.kind} in ('medical', 'procedure', 'package')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// payment_accounts (models/PaymentAccount.ts)
// manual.* is read whole -> jsonb, except manual.qrImage (select:false, large data URL) which is
// its own column so it can be left out by default.
// ---------------------------------------------------------------------------------------------

export type PaymentAccountManual = {
  accountName?: string;
  number?: string;
  bankName?: string;
  instructions?: string;
};

export const paymentAccounts = pgTable(
  'payment_accounts',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    ownerType: text('owner_type', { enum: ['clinic', 'doctor'] }).notNull(),
    doctorId: idRef('doctor_id').references((): AnyPgColumn => doctors.id),
    provider: text('provider', { enum: PAYMENT_PROVIDERS }).notNull(),
    label: text('label').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    enabled: boolean('enabled').notNull().default(true),
    secretKeyEnc: text('secret_key_enc'), // select:false
    webhookSecretEnc: text('webhook_secret_enc'), // select:false
    publicKey: text('public_key'),
    secretLast4: text('secret_last4'),
    mode: text('mode', { enum: ['live', 'test'] }),
    webhookToken: text('webhook_token').notNull(),
    manual: jsonb('manual').$type<PaymentAccountManual>(),
    manualQrImage: text('manual_qr_image'), // manual.qrImage, select:false
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    lastWebhookAt: timestamp('last_webhook_at', { withTimezone: true }),
    createdById: idRef('created_by_id').references(() => users.id), // Mongoose field: createdBy
    ...timestamps,
  },
  (t) => [
    uniqueIndex('payment_accounts_webhook_token_uq').on(t.webhookToken),
    index('payment_accounts_tenant_owner_doctor_idx').on(t.tenantId, t.ownerType, t.doctorId),
    // Mongo: one { tenantId, ownerType, doctorId } with isDefault: true (missing doctorId counted
    // as one value). Postgres treats nulls as distinct, so the clinic and doctor cases are split.
    uniqueIndex('payment_accounts_clinic_default_uq')
      .on(t.tenantId, t.ownerType)
      .where(sql`${t.isDefault} and ${t.doctorId} is null`),
    uniqueIndex('payment_accounts_doctor_default_uq')
      .on(t.tenantId, t.ownerType, t.doctorId)
      .where(sql`${t.isDefault} and ${t.doctorId} is not null`),
    check('payment_accounts_owner_type_chk', sql`${t.ownerType} in ('clinic', 'doctor')`),
    check(
      'payment_accounts_provider_chk',
      sql`${t.provider} in ('paymongo', 'xendit', 'maya', 'manual_qr', 'bank_transfer')`
    ),
    check('payment_accounts_mode_chk', sql`${t.mode} in ('live', 'test')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// clinic_sponsorships (models/ClinicSponsorship.ts)
// payments[] is matched with $elemMatch / 'payments.$' -> child table clinic_sponsorship_payments.
// ---------------------------------------------------------------------------------------------

export const SPONSORSHIP_STATUS_VALUES = ['pending', 'accepted', 'declined', 'cancelled', 'ended'] as const;

export const clinicSponsorships = pgTable(
  'clinic_sponsorships',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    repId: idRef('rep_id').notNull().references((): AnyPgColumn => medicalRepresentatives.id),
    repUserId: idRef('rep_user_id')
      .notNull()
      .references(() => users.id),
    initiatedBy: text('initiated_by', { enum: ['clinic', 'rep'] }).notNull(),
    initiatedByUserId: idRef('initiated_by_user_id')
      .notNull()
      .references(() => users.id),
    message: text('message'),
    status: text('status', { enum: SPONSORSHIP_STATUS_VALUES }).notNull().default('pending'),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
    respondedById: idRef('responded_by_id').references(() => users.id), // Mongoose field: respondedBy
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endedBy: text('ended_by', { enum: ['clinic', 'rep'] }),
    paidThrough: timestamp('paid_through', { withTimezone: true }),
    reminderSentFor: timestamp('reminder_sent_for', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('clinic_sponsorships_tenant_status_created_idx').on(t.tenantId, t.status, t.createdAt.desc()),
    index('clinic_sponsorships_rep_user_status_created_idx').on(t.repUserId, t.status, t.createdAt.desc()),
    // Mongo one_open_per_clinic.
    uniqueIndex('clinic_sponsorships_one_open_per_clinic_uq')
      .on(t.tenantId)
      .where(sql`${t.status} in ('pending', 'accepted')`),
    index('clinic_sponsorships_status_paid_through_idx').on(t.status, t.paidThrough),
    index('clinic_sponsorships_rep_idx').on(t.repId),
    check(
      'clinic_sponsorships_status_chk',
      sql`${t.status} in ('pending', 'accepted', 'declined', 'cancelled', 'ended')`
    ),
    check('clinic_sponsorships_initiated_by_chk', sql`${t.initiatedBy} in ('clinic', 'rep')`),
    check('clinic_sponsorships_ended_by_chk', sql`${t.endedBy} in ('clinic', 'rep')`),
  ]
);

/** clinic_sponsorships.payments[] */
export const clinicSponsorshipPayments = pgTable(
  'clinic_sponsorship_payments',
  {
    id: idPk(),
    sponsorshipId: idRef('sponsorship_id')
      .notNull()
      .references(() => clinicSponsorships.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    orderId: text('order_id').notNull(),
    paymentId: text('payment_id').notNull(),
    months: integer('months').notNull(),
    amount: money('amount').notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }).notNull().defaultNow(),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
  },
  (t) => [
    index('clinic_sponsorship_payments_sponsorship_idx').on(t.sponsorshipId, t.position),
    index('clinic_sponsorship_payments_order_id_idx').on(t.orderId),
  ]
);

// ---------------------------------------------------------------------------------------------
// subscription_orders (models/SubscriptionOrder.ts; Mongo collection `paypalorders`)
// ---------------------------------------------------------------------------------------------

export const subscriptionOrders = pgTable(
  'subscription_orders',
  {
    id: idPk(),
    orderId: text('order_id').notNull(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    plan: text('plan').notNull(),
    billingCycle: text('billing_cycle', { enum: ['monthly', 'yearly'] }).notNull(),
    amount: money('amount').notNull(),
    currency: text('currency').notNull().default('PHP'),
    status: text('status', { enum: ['pending', 'processing', 'completed', 'failed'] }).notNull().default('pending'),
    provider: text('provider', { enum: ['paypal', 'paymongo'] }).default('paymongo'),
    gatewayId: text('gateway_id'),
    months: integer('months'),
    sponsorshipId: idRef('sponsorship_id').references(() => clinicSponsorships.id),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('subscription_orders_order_id_uq').on(t.orderId),
    index('subscription_orders_tenant_idx').on(t.tenantId),
    index('subscription_orders_gateway_id_idx').on(t.gatewayId).where(sql`${t.gatewayId} is not null`),
    index('subscription_orders_sponsorship_idx').on(t.sponsorshipId),
    // TTL: delete where status = 'pending' and created_at < now() - interval '2 hours'
    // (Mongo TTL with partialFilterExpression { status: 'pending' }; abandoned checkouts only.)
    index('subscription_orders_pending_created_idx').on(t.createdAt).where(sql`${t.status} = 'pending'`),
    check('subscription_orders_billing_cycle_chk', sql`${t.billingCycle} in ('monthly', 'yearly')`),
    check('subscription_orders_status_chk', sql`${t.status} in ('pending', 'processing', 'completed', 'failed')`),
    check('subscription_orders_provider_chk', sql`${t.provider} in ('paypal', 'paymongo')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// platform_invoices (models/PlatformInvoice.ts)
// seller / buyer are Mixed snapshots taken at issue -> jsonb.
// ---------------------------------------------------------------------------------------------

export const platformInvoices = pgTable(
  'platform_invoices',
  {
    id: idPk(),
    orderId: text('order_id').notNull(), // subscription_orders.order_id (string ref, not an FK)
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    transactionId: text('transaction_id'),
    serialNo: text('serial_no'),
    status: text('status', { enum: ['pending', 'held', 'issued', 'cancelled'] }).notNull().default('pending'),
    heldReason: text('held_reason'),
    lockAt: timestamp('lock_at', { withTimezone: true }),
    plan: text('plan').notNull(),
    billingCycle: text('billing_cycle', { enum: ['monthly', 'yearly'] }).notNull(),
    months: integer('months'),
    sponsoredClinic: text('sponsored_clinic'),
    paidThrough: timestamp('paid_through', { withTimezone: true }),
    paidAt: timestamp('paid_at', { withTimezone: true }).notNull(),
    amount: money('amount').notNull(),
    currency: text('currency').notNull().default('PHP'),
    vatableSales: money('vatable_sales').notNull().default(0),
    vatAmount: money('vat_amount').notNull().default(0),
    seller: jsonb('seller').$type<BillingIssuer>(),
    buyer: jsonb('buyer').$type<PlatformInvoiceBuyer>(),
    issuedAt: timestamp('issued_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledReason: text('cancelled_reason'),
    emailedAt: timestamp('emailed_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('platform_invoices_order_id_uq').on(t.orderId),
    uniqueIndex('platform_invoices_serial_no_uq').on(t.serialNo).where(sql`${t.serialNo} is not null`),
    index('platform_invoices_status_idx').on(t.status),
    index('platform_invoices_tenant_paid_at_idx').on(t.tenantId, t.paidAt.desc()),
    check('platform_invoices_status_chk', sql`${t.status} in ('pending', 'held', 'issued', 'cancelled')`),
    check('platform_invoices_billing_cycle_chk', sql`${t.billingCycle} in ('monthly', 'yearly')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// hmo_claim_batches (models/HmoClaimBatch.ts)
// claims[] are regex-searched ('claims.patientName' …) and totalled -> hmo_claim_batch_claims.
// remittances[] are $unwind-ed for payer stats (lib/hmo-claims.ts) -> hmo_claim_batch_remittances.
// ---------------------------------------------------------------------------------------------

export const hmoClaimBatches = pgTable(
  'hmo_claim_batches',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    hmoId: idRef('hmo_id') // Mongoose field: hmo
      .notNull()
      .references(() => hmos.id),
    hmoName: text('hmo_name').notNull(),
    batchNumber: text('batch_number').notNull(),
    status: text('status', { enum: ['draft', 'submitted', 'partial', 'paid', 'closed'] }).notNull().default('draft'),
    totalClaimed: money('total_claimed').notNull().default(0),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    dueAt: timestamp('due_at', { withTimezone: true }),
    notes: text('notes'),
    postingSince: timestamp('posting_since', { withTimezone: true }), // posting lock (lib/hmo-claims.ts takeForPosting)
    createdById: idRef('created_by_id').references(() => users.id), // Mongoose field: createdBy
    ...timestamps,
  },
  (t) => [
    uniqueIndex('hmo_claim_batches_tenant_batch_number_uq').on(t.tenantId, t.batchNumber),
    index('hmo_claim_batches_tenant_status_created_idx').on(t.tenantId, t.status, t.createdAt.desc()),
    index('hmo_claim_batches_tenant_hmo_created_idx').on(t.tenantId, t.hmoId, t.createdAt.desc()),
    check(
      'hmo_claim_batches_status_chk',
      sql`${t.status} in ('draft', 'submitted', 'partial', 'paid', 'closed')`
    ),
  ]
);

// ---------------------------------------------------------------------------------------------
// invoices (models/Invoice.ts)
// Child tables: items, discounts, payments, payLinks, paymentClaims (all totalled, unwound,
// positionally updated or $elemMatch-ed; see billing.md).
// Flattened: philhealth.* -> philhealth_*, insurance.* -> insurance_*, bir.* -> bir_* (queried/indexed).
// jsonb: billedTo, taxBreakdown (read whole), paymentRemindersSent (only $push + existence check).
// tenant_id is nullable: optional in Mongoose (NOT NULL candidate).
// ---------------------------------------------------------------------------------------------

export const INVOICE_PAYMENT_METHODS = [
  'cash', 'gcash', 'bank_transfer', 'card', 'check', 'insurance', 'hmo', 'philhealth', 'cwt', 'online', 'other',
] as const;
export const PHILHEALTH_CLAIM_STATUSES = ['draft', 'filed', 'paid', 'part_paid', 'returned', 'denied'] as const;

export type InvoiceBilledTo = {
  name?: string;
  address?: { street?: string; city?: string; state?: string; zipCode?: string };
};

export type InvoiceTaxBreakdown = {
  regime: 'vat' | 'non_vat';
  grossSales: number;
  vatableSales: number;
  vatAmount: number;
  vatExemptSales: number;
  zeroRatedSales: number;
  lessVat: number;
  statutoryDiscount: number;
};

export const invoices = pgTable(
  'invoices',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    patientId: idRef('patient_id').references((): AnyPgColumn => patients.id, { onDelete: 'set null' }), // Mongoose field: patient; dangles after patient erasure
    billedTo: jsonb('billed_to').$type<InvoiceBilledTo>(),
    visitId: idRef('visit_id').references((): AnyPgColumn => visits.id), // Mongoose field: visit
    invoiceNumber: text('invoice_number'),
    subtotal: money('subtotal'),
    professionalFee: money('professional_fee').default(0),
    professionalFeeDoctorId: idRef('professional_fee_doctor_id').references((): AnyPgColumn => doctors.id),
    professionalFeeType: text('professional_fee_type', { enum: ['consultation', 'procedure', 'reading', 'other'] }),
    professionalFeeNotes: text('professional_fee_notes'),
    tax: money('tax'),
    total: money('total'),
    taxBreakdown: jsonb('tax_breakdown').$type<InvoiceTaxBreakdown>(),

    // philhealth (all null when the bill has no PhilHealth claim; subdoc defaults applied app-side)
    philhealthPin: text('philhealth_pin'),
    philhealthRelationship: text('philhealth_relationship', { enum: ['member', 'dependent'] }),
    philhealthMemberName: text('philhealth_member_name'),
    philhealthCaseRateId: idRef('philhealth_case_rate_id').references(() => philhealthCaseRates.id),
    philhealthCaseRateCode: text('philhealth_case_rate_code'),
    philhealthCaseRateDescription: text('philhealth_case_rate_description'),
    philhealthHciAmount: money('philhealth_hci_amount'),
    philhealthPfAmount: money('philhealth_pf_amount'),
    philhealthAmount: money('philhealth_amount'),
    philhealthServedOn: timestamp('philhealth_served_on', { withTimezone: true }),
    philhealthStatus: text('philhealth_status', { enum: PHILHEALTH_CLAIM_STATUSES }),
    philhealthClaimNumber: text('philhealth_claim_number'),
    philhealthFiledAt: timestamp('philhealth_filed_at', { withTimezone: true }),
    philhealthPaidAt: timestamp('philhealth_paid_at', { withTimezone: true }),
    philhealthPaidAmount: money('philhealth_paid_amount'),
    philhealthWithheldAmount: money('philhealth_withheld_amount'),
    philhealthNote: text('philhealth_note'),
    philhealthReturnedAt: timestamp('philhealth_returned_at', { withTimezone: true }),
    philhealthDeniedAt: timestamp('philhealth_denied_at', { withTimezone: true }),

    // bir (BIR sales invoice serial, set once)
    birSerialNo: text('bir_serial_no'),
    birIssuedAt: timestamp('bir_issued_at', { withTimezone: true }),
    birIssuedById: idRef('bir_issued_by_id').references(() => users.id),
    birLockAt: timestamp('bir_lock_at', { withTimezone: true }),

    // insurance / HMO claim
    insuranceProvider: text('insurance_provider'),
    insurancePolicyNumber: text('insurance_policy_number'),
    insuranceMemberId: text('insurance_member_id'),
    insuranceCoverageType: text('insurance_coverage_type', { enum: ['full', 'partial', 'co-pay'] }),
    insuranceCoverageAmount: money('insurance_coverage_amount'),
    insuranceClaimNumber: text('insurance_claim_number'),
    insuranceStatus: text('insurance_status', { enum: ['pending', 'approved', 'rejected', 'paid'] }),
    insuranceNotes: text('insurance_notes'),
    insuranceHmoId: idRef('insurance_hmo_id').references(() => hmos.id),
    insuranceLoaNumber: text('insurance_loa_number'),
    insuranceLoaDate: timestamp('insurance_loa_date', { withTimezone: true }),
    insuranceBatchId: idRef('insurance_batch_id').references(() => hmoClaimBatches.id),
    insuranceSubmittedAt: timestamp('insurance_submitted_at', { withTimezone: true }),
    insurancePaidAmount: money('insurance_paid_amount'),
    insuranceWithheldAmount: money('insurance_withheld_amount'),
    insuranceDenialReason: text('insurance_denial_reason'),

    outstandingBalance: money('outstanding_balance'),
    totalPaid: money('total_paid'),
    status: text('status', { enum: ['unpaid', 'partial', 'paid', 'refunded'] }).notNull().default('unpaid'),
    archived: boolean('archived'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    paymentRemindersSent: jsonb('payment_reminders_sent').$type<{ level: number; sentAt: string }[]>(),
    createdById: idRef('created_by_id').references(() => users.id), // Mongoose field: createdBy
    ...timestamps,
  },
  (t) => [
    index('invoices_patient_idx').on(t.patientId),
    index('invoices_tenant_patient_created_idx').on(t.tenantId, t.patientId, t.createdAt.desc()),
    // Mongo uniq_tenant_invoiceNumber (partial: invoiceNumber is a string).
    uniqueIndex('invoices_tenant_invoice_number_uq')
      .on(t.tenantId, t.invoiceNumber)
      .where(sql`${t.invoiceNumber} is not null`),
    index('invoices_tenant_archived_created_idx').on(t.tenantId, t.archived, t.createdAt),
    index('invoices_tenant_created_by_created_idx').on(t.tenantId, t.createdById, t.createdAt.desc()),
    index('invoices_tenant_status_created_idx').on(t.tenantId, t.status, t.createdAt.desc()),
    index('invoices_tenant_patient_status_idx').on(t.tenantId, t.patientId, t.status),
    index('invoices_tenant_insurance_status_idx').on(t.tenantId, t.insuranceStatus),
    index('invoices_tenant_insurance_hmo_batch_idx').on(t.tenantId, t.insuranceHmoId, t.insuranceBatchId),
    index('invoices_tenant_philhealth_status_served_on_idx').on(t.tenantId, t.philhealthStatus, t.philhealthServedOn),
    index('invoices_tenant_created_status_idx').on(t.tenantId, t.createdAt, t.status),
    index('invoices_tenant_visit_status_idx').on(t.tenantId, t.visitId, t.status),
    // Mongo uniq_tenant_birSerial: a BIR serial is issued once per clinic.
    uniqueIndex('invoices_tenant_bir_serial_no_uq')
      .on(t.tenantId, t.birSerialNo)
      .where(sql`${t.birSerialNo} is not null`),
    index('invoices_tenant_bir_issued_at_idx').on(t.tenantId, t.birIssuedAt),
    index('invoices_insurance_batch_idx').on(t.insuranceBatchId),
    check('invoices_status_chk', sql`${t.status} in ('unpaid', 'partial', 'paid', 'refunded')`),
    check(
      'invoices_professional_fee_type_chk',
      sql`${t.professionalFeeType} in ('consultation', 'procedure', 'reading', 'other')`
    ),
    check('invoices_philhealth_relationship_chk', sql`${t.philhealthRelationship} in ('member', 'dependent')`),
    check(
      'invoices_philhealth_status_chk',
      sql`${t.philhealthStatus} in ('draft', 'filed', 'paid', 'part_paid', 'returned', 'denied')`
    ),
    // The philhealth subdoc required pin, caseRateCode and servedOn whenever it was present.
    check(
      'invoices_philhealth_required_chk',
      sql`${t.philhealthStatus} is null or (${t.philhealthPin} is not null and ${t.philhealthCaseRateCode} is not null and ${t.philhealthServedOn} is not null)`
    ),
    check('invoices_insurance_coverage_type_chk', sql`${t.insuranceCoverageType} in ('full', 'partial', 'co-pay')`),
    check('invoices_insurance_status_chk', sql`${t.insuranceStatus} in ('pending', 'approved', 'rejected', 'paid')`),
  ]
);

/** invoices.items[] — $unwind-ed and totalled by category / service (reports/income, lib/services-page.ts). */
export const invoiceItems = pgTable(
  'invoice_items',
  {
    id: idPk(),
    invoiceId: idRef('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    serviceId: idRef('service_id').references(() => services.id),
    code: text('code'),
    description: text('description'),
    category: text('category'),
    quantity: numeric('quantity', { precision: 12, scale: 3, mode: 'number' }).notNull().default(1),
    unitPrice: money('unit_price').notNull().default(0),
    total: money('total').notNull().default(0),
    vatClass: text('vat_class', { enum: VAT_CLASSES }),
  },
  (t) => [
    index('invoice_items_invoice_idx').on(t.invoiceId, t.position),
    index('invoice_items_service_idx').on(t.serviceId),
    check('invoice_items_vat_class_chk', sql`${t.vatClass} in ('vatable', 'exempt', 'zero_rated')`),
  ]
);

/** invoices.discounts[] — totalled in reports/income ($sum discounts.amount). */
export const invoiceDiscounts = pgTable(
  'invoice_discounts',
  {
    id: idPk(),
    invoiceId: idRef('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    type: text('type', { enum: ['pwd', 'senior', 'membership', 'promotional', 'other'] }).notNull(),
    reason: text('reason'),
    idNumber: text('id_number'), // OSCA / PWD ID, for the BIR senior/PWD sales books
    percentage: pct('percentage'),
    amount: money('amount'),
    appliedById: idRef('applied_by_id').references(() => users.id), // Mongoose field: appliedBy
  },
  (t) => [
    index('invoice_discounts_invoice_idx').on(t.invoiceId, t.position),
    check(
      'invoice_discounts_type_chk',
      sql`${t.type} in ('pwd', 'senior', 'membership', 'promotional', 'other')`
    ),
  ]
);

/**
 * invoices.payments[] — $unwind-ed by every income report, positionally updated on refunds
 * (lib/payments/invoice-pay.ts), matched on referenceNo (lib/paymongo-apply.ts).
 */
export const invoicePayments = pgTable(
  'invoice_payments',
  {
    id: idPk(), // keeps the Mongo subdocument _id
    invoiceId: idRef('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    method: text('method', { enum: INVOICE_PAYMENT_METHODS }).notNull(),
    amount: money('amount').notNull(),
    date: timestamp('date', { withTimezone: true }).notNull().defaultNow(),
    receiptNo: text('receipt_no'),
    referenceNo: text('reference_no'),
    processedById: idRef('processed_by_id').references(() => users.id), // Mongoose field: processedBy
    notes: text('notes'),
    accountId: idRef('account_id').references(() => paymentAccounts.id),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    refundedAmount: money('refunded_amount'),
  },
  (t) => [
    index('invoice_payments_invoice_idx').on(t.invoiceId, t.position),
    index('invoice_payments_date_idx').on(t.date),
    index('invoice_payments_reference_no_idx').on(t.referenceNo).where(sql`${t.referenceNo} is not null`),
    index('invoice_payments_account_idx').on(t.accountId),
    check(
      'invoice_payments_method_chk',
      sql`${t.method} in ('cash', 'gcash', 'bank_transfer', 'card', 'check', 'insurance', 'hmo', 'philhealth', 'cwt', 'online', 'other')`
    ),
  ]
);

/** invoices.payLinks[] — online checkouts started; matched with $elemMatch { checkoutId, accountId }. */
export const invoicePayLinks = pgTable(
  'invoice_pay_links',
  {
    id: idPk(),
    invoiceId: idRef('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    checkoutId: text('checkout_id').notNull(),
    accountId: idRef('account_id')
      .notNull()
      .references(() => paymentAccounts.id),
    provider: text('provider').notNull(),
    amount: money('amount').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('invoice_pay_links_invoice_idx').on(t.invoiceId, t.createdAt),
    index('invoice_pay_links_checkout_account_idx').on(t.checkoutId, t.accountId),
  ]
);

/** invoices.paymentClaims[] — "I've paid" notices; updated via 'paymentClaims.$' by _id. */
export const invoicePaymentClaims = pgTable(
  'invoice_payment_claims',
  {
    id: idPk(), // keeps the Mongo subdocument _id (the API addresses claims by it)
    invoiceId: idRef('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    accountId: idRef('account_id').references(() => paymentAccounts.id),
    method: text('method', { enum: ['gcash', 'bank_transfer', 'other'] }).notNull(),
    amount: money('amount').notNull(),
    referenceNo: text('reference_no').notNull(),
    payerName: text('payer_name'),
    note: text('note'),
    status: text('status', { enum: ['pending', 'confirmed', 'rejected'] }).notNull().default('pending'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedById: idRef('decided_by_id').references(() => users.id), // Mongoose field: decidedBy
    reason: text('reason'),
  },
  (t) => [
    index('invoice_payment_claims_invoice_status_idx').on(t.invoiceId, t.status),
    check('invoice_payment_claims_method_chk', sql`${t.method} in ('gcash', 'bank_transfer', 'other')`),
    check('invoice_payment_claims_status_chk', sql`${t.status} in ('pending', 'confirmed', 'rejected')`),
  ]
);

/** hmo_claim_batches.claims[] — one line per invoice in the transmittal. */
export const hmoClaimBatchClaims = pgTable(
  'hmo_claim_batch_claims',
  {
    id: idPk(),
    batchId: idRef('batch_id')
      .notNull()
      .references(() => hmoClaimBatches.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    invoiceId: idRef('invoice_id') // Mongoose field: invoice
      .notNull()
      .references(() => invoices.id),
    invoiceNumber: text('invoice_number'),
    patientName: text('patient_name'),
    memberId: text('member_id'),
    loaNumber: text('loa_number'),
    amount: money('amount').notNull(),
    paid: money('paid').notNull().default(0),
    withheld: money('withheld').notNull().default(0),
    suggestedWithheld: money('suggested_withheld').notNull().default(0),
    status: text('status', { enum: ['pending', 'paid', 'short_paid', 'denied'] }).notNull().default('pending'),
    denialReason: text('denial_reason'),
  },
  (t) => [
    index('hmo_claim_batch_claims_batch_idx').on(t.batchId, t.position),
    index('hmo_claim_batch_claims_invoice_idx').on(t.invoiceId),
    check(
      'hmo_claim_batch_claims_status_chk',
      sql`${t.status} in ('pending', 'paid', 'short_paid', 'denied')`
    ),
  ]
);

/** hmo_claim_batches.remittances[] — payments received against a transmittal. */
export const hmoClaimBatchRemittances = pgTable(
  'hmo_claim_batch_remittances',
  {
    id: idPk(), // keeps the Mongo subdocument _id
    batchId: idRef('batch_id')
      .notNull()
      .references(() => hmoClaimBatches.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    date: timestamp('date', { withTimezone: true }).notNull(),
    reference: text('reference'),
    net: money('net').notNull().default(0),
    withheld: money('withheld').notNull().default(0),
    form2307Received: boolean('form_2307_received').notNull().default(false),
    recordedById: idRef('recorded_by_id').references(() => users.id), // Mongoose field: recordedBy
    notes: text('notes'),
  },
  (t) => [
    index('hmo_claim_batch_remittances_batch_idx').on(t.batchId, t.position),
    index('hmo_claim_batch_remittances_date_idx').on(t.date),
  ]
);
