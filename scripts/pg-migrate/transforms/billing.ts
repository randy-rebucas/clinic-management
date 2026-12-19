import {
  clinicSponsorshipPayments,
  clinicSponsorships,
  hmoClaimBatchClaims,
  hmoClaimBatches,
  hmoClaimBatchRemittances,
  hmos,
  invoiceDiscounts,
  invoiceItems,
  invoicePaymentClaims,
  invoicePayLinks,
  invoicePayments,
  invoices,
  paymentAccounts,
  philhealthCaseRates,
  platformInvoices,
  subscriptionOrders,
} from '../../../lib/db/schema';
import { createHash } from 'crypto';
import {
  date, docId, int, json, jsonOrNull, num, oid, stamps, str, type Doc, type Out, type Transform,
} from '../lib';

/** Transforms for docs/postgres-migration/billing.md. */

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/**
 * Id for a child row: the subdocument's own _id when it has one, else (`_id: false` arrays) an id
 * derived from (parent, array, index), so a re-run or verify.ts's round-trip gets the same id.
 */
function childId(sub: Doc, parentId: string, kind: string, index: number): string {
  return oid(sub?._id) ?? createHash('md5').update(`${parentId}:${kind}:${index}`).digest('hex').slice(0, 24);
}
/** Mongoose `default: true/false` booleans: a stored boolean wins, else the default. */
const boolOr = (v: unknown, dflt: boolean): boolean => (typeof v === 'boolean' ? v : dflt);

// ---- invoices (+ items, discounts, payments, pay links, payment claims) ----

export const invoiceTransform: Transform = {
  collection: 'invoices',
  tables: [invoices, invoiceItems, invoiceDiscounts, invoicePayments, invoicePayLinks, invoicePaymentClaims],
  map(d) {
    const id = docId(d);
    const { createdAt } = stamps(d);
    const ph = d.philhealth ?? {};
    const bir = d.bir ?? {};
    const ins = d.insurance ?? {};
    const out: Out = [[invoices, {
      id,
      tenantId: oid(d.tenantId),
      patientId: oid(d.patient),
      billedTo: jsonOrNull(d.billedTo),
      visitId: oid(d.visit),
      invoiceNumber: str(d.invoiceNumber),
      subtotal: num(d.subtotal),
      professionalFee: num(d.professionalFee) ?? 0,
      professionalFeeDoctorId: oid(d.professionalFeeDoctor),
      professionalFeeType: str(d.professionalFeeType),
      professionalFeeNotes: str(d.professionalFeeNotes),
      tax: num(d.tax),
      total: num(d.total),
      taxBreakdown: jsonOrNull(d.taxBreakdown),

      // Subdoc defaults (relationship 'member', status 'draft', amounts 0) apply only when a claim exists.
      philhealthPin: str(ph.pin),
      philhealthRelationship: str(ph.relationship) ?? (d.philhealth ? 'member' : null),
      philhealthMemberName: str(ph.memberName),
      philhealthCaseRateId: oid(ph.caseRate),
      philhealthCaseRateCode: str(ph.caseRateCode),
      philhealthCaseRateDescription: str(ph.caseRateDescription),
      philhealthHciAmount: num(ph.hciAmount) ?? (d.philhealth ? 0 : null),
      philhealthPfAmount: num(ph.pfAmount) ?? (d.philhealth ? 0 : null),
      philhealthAmount: num(ph.amount) ?? (d.philhealth ? 0 : null),
      philhealthServedOn: date(ph.servedOn),
      philhealthStatus: str(ph.status) ?? (d.philhealth ? 'draft' : null),
      philhealthClaimNumber: str(ph.claimNumber),
      philhealthFiledAt: date(ph.filedAt),
      philhealthPaidAt: date(ph.paidAt),
      philhealthPaidAmount: num(ph.paidAmount),
      philhealthWithheldAmount: num(ph.withheldAmount),
      philhealthNote: str(ph.note),
      philhealthReturnedAt: date(ph.returnedAt),
      philhealthDeniedAt: date(ph.deniedAt),

      birSerialNo: str(bir.serialNo),
      birIssuedAt: date(bir.issuedAt),
      birIssuedById: oid(bir.issuedBy),
      birLockAt: date(bir.lockAt),

      insuranceProvider: str(ins.provider),
      insurancePolicyNumber: str(ins.policyNumber),
      insuranceMemberId: str(ins.memberId),
      insuranceCoverageType: str(ins.coverageType),
      insuranceCoverageAmount: num(ins.coverageAmount),
      insuranceClaimNumber: str(ins.claimNumber),
      insuranceStatus: str(ins.status),
      insuranceNotes: str(ins.notes),
      insuranceHmoId: oid(ins.hmo),
      insuranceLoaNumber: str(ins.loaNumber),
      insuranceLoaDate: date(ins.loaDate),
      insuranceBatchId: oid(ins.batch),
      insuranceSubmittedAt: date(ins.submittedAt),
      insurancePaidAmount: num(ins.paidAmount),
      insuranceWithheldAmount: num(ins.withheldAmount),
      insuranceDenialReason: str(ins.denialReason),

      outstandingBalance: num(d.outstandingBalance),
      totalPaid: num(d.totalPaid),
      status: str(d.status) ?? 'unpaid',
      archived: typeof d.archived === 'boolean' ? d.archived : null,
      archivedAt: date(d.archivedAt),
      paymentRemindersSent: jsonOrNull(d.paymentRemindersSent),
      createdById: oid(d.createdBy),
      ...stamps(d),
    }]];

    arr(d.items).forEach((it: Doc, position) => {
      out.push([invoiceItems, {
        id: childId(it, id, 'items', position),
        invoiceId: id,
        position,
        serviceId: oid(it.serviceId),
        code: str(it.code),
        description: str(it.description),
        category: str(it.category),
        quantity: num(it.quantity) ?? 1,
        unitPrice: num(it.unitPrice) ?? 0,
        total: num(it.total) ?? 0,
        vatClass: str(it.vatClass),
      }]);
    });

    arr(d.discounts).forEach((x: Doc, position) => {
      out.push([invoiceDiscounts, {
        id: childId(x, id, 'discounts', position),
        invoiceId: id,
        position,
        type: str(x.type),
        reason: str(x.reason),
        idNumber: str(x.idNumber),
        percentage: num(x.percentage),
        amount: num(x.amount),
        appliedById: oid(x.appliedBy),
      }]);
    });

    arr(d.payments).forEach((p: Doc, position) => {
      out.push([invoicePayments, {
        id: childId(p, id, 'payments', position),
        invoiceId: id,
        position,
        method: str(p.method),
        amount: num(p.amount),
        date: date(p.date) ?? createdAt,
        receiptNo: str(p.receiptNo),
        referenceNo: str(p.referenceNo),
        processedById: oid(p.processedBy),
        notes: str(p.notes),
        accountId: oid(p.accountId),
        refundedAt: date(p.refundedAt),
        refundedAmount: num(p.refundedAmount),
      }]);
    });

    arr(d.payLinks).forEach((l: Doc, position) => {
      out.push([invoicePayLinks, {
        id: childId(l, id, 'payLinks', position),
        invoiceId: id,
        checkoutId: str(l.checkoutId),
        accountId: oid(l.accountId),
        provider: str(l.provider),
        amount: num(l.amount),
        createdAt: date(l.createdAt) ?? createdAt,
      }]);
    });

    arr(d.paymentClaims).forEach((c: Doc, position) => {
      out.push([invoicePaymentClaims, {
        id: childId(c, id, 'paymentClaims', position),
        invoiceId: id,
        accountId: oid(c.accountId),
        method: str(c.method),
        amount: num(c.amount),
        referenceNo: str(c.referenceNo),
        payerName: str(c.payerName),
        note: str(c.note),
        status: str(c.status) ?? 'pending',
        submittedAt: date(c.submittedAt) ?? createdAt,
        decidedAt: date(c.decidedAt),
        decidedById: oid(c.decidedBy),
        reason: str(c.reason),
      }]);
    });
    return out;
  },
};

// ---- HMO directory and claim transmittals ----

export const hmoTransform: Transform = {
  collection: 'hmos',
  tables: [hmos],
  map(d) {
    return [[hmos, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      name: str(d.name),
      kind: str(d.kind) ?? 'hmo',
      code: str(d.code),
      contactName: str(d.contactName),
      email: str(d.email),
      phone: str(d.phone),
      address: str(d.address),
      paymentTermsDays: int(d.paymentTermsDays) ?? 30,
      withholdingServicesRate: num(d.withholdingServicesRate) ?? 2,
      withholdingProfessionalRate: num(d.withholdingProfessionalRate) ?? 10,
      requiresLoa: boolOr(d.requiresLoa, true),
      notes: str(d.notes),
      active: boolOr(d.active, true),
      ...stamps(d),
    }]];
  },
};

export const hmoClaimBatchTransform: Transform = {
  collection: 'hmoclaimbatches',
  tables: [hmoClaimBatches, hmoClaimBatchClaims, hmoClaimBatchRemittances],
  map(d) {
    const id = docId(d);
    const out: Out = [[hmoClaimBatches, {
      id,
      tenantId: oid(d.tenantId),
      hmoId: oid(d.hmo),
      hmoName: str(d.hmoName),
      batchNumber: str(d.batchNumber),
      status: str(d.status) ?? 'draft',
      totalClaimed: num(d.totalClaimed) ?? 0,
      submittedAt: date(d.submittedAt),
      dueAt: date(d.dueAt),
      notes: str(d.notes),
      postingSince: date(d.postingSince),
      createdById: oid(d.createdBy),
      ...stamps(d),
    }]];
    arr(d.claims).forEach((c: Doc, position) => {
      out.push([hmoClaimBatchClaims, {
        id: childId(c, id, 'claims', position),
        batchId: id,
        position,
        invoiceId: oid(c.invoice),
        invoiceNumber: str(c.invoiceNumber),
        patientName: str(c.patientName),
        memberId: str(c.memberId),
        loaNumber: str(c.loaNumber),
        amount: num(c.amount),
        paid: num(c.paid) ?? 0,
        withheld: num(c.withheld) ?? 0,
        suggestedWithheld: num(c.suggestedWithheld) ?? 0,
        status: str(c.status) ?? 'pending',
        denialReason: str(c.denialReason),
      }]);
    });
    arr(d.remittances).forEach((r: Doc, position) => {
      out.push([hmoClaimBatchRemittances, {
        id: childId(r, id, 'remittances', position),
        batchId: id,
        position,
        date: date(r.date),
        reference: str(r.reference),
        net: num(r.net) ?? 0,
        withheld: num(r.withheld) ?? 0,
        form2307Received: boolOr(r.form2307Received, false),
        recordedById: oid(r.recordedBy),
        notes: str(r.notes),
      }]);
    });
    return out;
  },
};

export const philhealthCaseRateTransform: Transform = {
  collection: 'philhealthcaserates',
  tables: [philhealthCaseRates],
  map(d) {
    return [[philhealthCaseRates, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      code: str(d.code),
      kind: str(d.kind) ?? 'medical',
      description: str(d.description),
      amount: num(d.amount),
      hciShare: num(d.hciShare) ?? 0,
      pfShare: num(d.pfShare) ?? 0,
      active: boolOr(d.active, true),
      ...stamps(d),
    }]];
  },
};

// ---- clinic payment accounts ----

export const paymentAccountTransform: Transform = {
  collection: 'paymentaccounts',
  tables: [paymentAccounts],
  map(d) {
    // manual.qrImage (select:false, large data URL) gets its own column; the rest stays jsonb.
    const { qrImage, ...manual } = (d.manual ?? {}) as Doc;
    return [[paymentAccounts, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      ownerType: str(d.ownerType),
      doctorId: oid(d.doctorId),
      provider: str(d.provider),
      label: str(d.label),
      isDefault: boolOr(d.isDefault, false),
      enabled: boolOr(d.enabled, true),
      secretKeyEnc: str(d.secretKeyEnc),
      webhookSecretEnc: str(d.webhookSecretEnc),
      publicKey: str(d.publicKey),
      secretLast4: str(d.secretLast4),
      mode: str(d.mode),
      webhookToken: str(d.webhookToken),
      manual: jsonOrNull(manual),
      manualQrImage: str(qrImage),
      verifiedAt: date(d.verifiedAt),
      lastWebhookAt: date(d.lastWebhookAt),
      createdById: oid(d.createdBy),
      ...stamps(d),
    }]];
  },
};

// ---- platform side: subscription orders, platform BIR invoices, rep sponsorships ----

export const subscriptionOrderTransform: Transform = {
  collection: 'paypalorders',
  tables: [subscriptionOrders],
  map(d) {
    return [[subscriptionOrders, {
      id: docId(d),
      orderId: str(d.orderId),
      tenantId: oid(d.tenantId),
      plan: str(d.plan),
      billingCycle: str(d.billingCycle),
      amount: num(d.amount),
      currency: str(d.currency) ?? 'PHP',
      status: str(d.status) ?? 'pending',
      provider: str(d.provider), // PayPal-era orders have none; left null rather than defaulted to paymongo
      gatewayId: str(d.gatewayId),
      months: int(d.months),
      sponsorshipId: oid(d.sponsorshipId),
      ...stamps(d),
    }]];
  },
};

export const platformInvoiceTransform: Transform = {
  collection: 'platforminvoices',
  tables: [platformInvoices],
  map(d) {
    return [[platformInvoices, {
      id: docId(d),
      orderId: str(d.orderId),
      tenantId: oid(d.tenantId),
      transactionId: str(d.transactionId),
      serialNo: str(d.serialNo),
      status: str(d.status) ?? 'pending',
      heldReason: str(d.heldReason),
      lockAt: date(d.lockAt),
      plan: str(d.plan),
      billingCycle: str(d.billingCycle),
      months: int(d.months),
      sponsoredClinic: str(d.sponsoredClinic),
      paidThrough: date(d.paidThrough),
      paidAt: date(d.paidAt),
      amount: num(d.amount),
      currency: str(d.currency) ?? 'PHP',
      vatableSales: num(d.vatableSales) ?? 0,
      vatAmount: num(d.vatAmount) ?? 0,
      seller: d.seller == null ? null : json(d.seller),
      buyer: d.buyer == null ? null : json(d.buyer),
      issuedAt: date(d.issuedAt),
      cancelledAt: date(d.cancelledAt),
      cancelledReason: str(d.cancelledReason),
      emailedAt: date(d.emailedAt),
      ...stamps(d),
    }]];
  },
};

export const clinicSponsorshipTransform: Transform = {
  collection: 'clinicsponsorships',
  tables: [clinicSponsorships, clinicSponsorshipPayments],
  map(d) {
    const id = docId(d);
    const { createdAt } = stamps(d);
    const out: Out = [[clinicSponsorships, {
      id,
      tenantId: oid(d.tenantId),
      repId: oid(d.repId),
      repUserId: oid(d.repUserId),
      initiatedBy: str(d.initiatedBy),
      initiatedByUserId: oid(d.initiatedByUserId),
      message: str(d.message),
      status: str(d.status) ?? 'pending',
      respondedAt: date(d.respondedAt),
      respondedById: oid(d.respondedBy),
      endedAt: date(d.endedAt),
      endedBy: str(d.endedBy),
      paidThrough: date(d.paidThrough),
      reminderSentFor: date(d.reminderSentFor),
      ...stamps(d),
    }]];
    arr(d.payments).forEach((p: Doc, position) => {
      out.push([clinicSponsorshipPayments, {
        id: childId(p, id, 'payments', position),
        sponsorshipId: id,
        position,
        orderId: str(p.orderId),
        paymentId: str(p.paymentId),
        months: int(p.months),
        amount: num(p.amount),
        paidAt: date(p.paidAt) ?? createdAt,
        refundedAt: date(p.refundedAt),
      }]);
    });
    return out;
  },
};

export const billingTransforms: Transform[] = [
  invoiceTransform,
  hmoTransform,
  hmoClaimBatchTransform,
  philhealthCaseRateTransform,
  paymentAccountTransform,
  subscriptionOrderTransform,
  platformInvoiceTransform,
  clinicSponsorshipTransform,
];
