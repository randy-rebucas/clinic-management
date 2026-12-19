import { createHash } from 'crypto';
import {
  medicalRepresentativePayments,
  medicalRepresentatives,
  medicalRepresentativeVisitProducts,
  medicalRepresentativeVisits,
  repAccessRequests,
  repAiUsages,
  repAppSignups,
  repDeliveries,
  repDeliveryLines,
  repReferralCodes,
  repStockLinks,
  repTeamManagers,
  repTeamPayments,
  repTeams,
  repTenants,
} from '../../../lib/db/schema';
import {
  bool, date, docId, int, json, jsonOrNull, num, oid, oids, stamps, str, strArray, type Out, type Transform,
} from '../lib';

/** Transforms for docs/postgres-migration/reps.md. */

/**
 * Id for a subdocument stored with `_id: false` (payment history, delivery lines). Derived from
 * the parent id, the table and the array index, so re-running the copy (and verify.ts, which
 * re-runs the transform and looks rows up by id) produces the same id every time.
 */
function childId(parentId: string, kind: string, position: number): string {
  return createHash('md5').update(`${parentId}:${kind}:${position}`).digest('hex').slice(0, 24);
}

/**
 * subscription.paymentHistory[] rows. A paymentId seen earlier in the same array is skipped:
 * unique (parent, payment_id) replaces Mongo's `$ne paymentId` guard, and the first entry is the
 * one that was applied. position keeps the original array index.
 */
function paymentEntries(history: unknown): Array<{ p: any; position: number }> {
  const seen = new Set<string>();
  const out: Array<{ p: any; position: number }> = [];
  (Array.isArray(history) ? history : []).forEach((p: any, position: number) => {
    const key = str(p?.paymentId);
    if (key != null) {
      if (seen.has(key)) return;
      seen.add(key);
    }
    out.push({ p, position });
  });
  return out;
}

export const medicalRepresentativeTransform: Transform = {
  collection: 'medicalrepresentatives',
  tables: [medicalRepresentatives, repTenants, medicalRepresentativePayments],
  map(d) {
    const id = docId(d);
    const sub = d.subscription ?? {};
    const perf = d.performanceMetrics ?? {};
    const invite = d.teamInvite ?? {};
    const email = str(d.email);
    const out: Out = [[medicalRepresentatives, {
      id,
      userId: oid(d.userId),
      firstName: str(d.firstName),
      lastName: str(d.lastName),
      // The model's own lowercase + trim. Variants that collide after it are rejected by
      // medical_representatives_email_uq, never merged.
      email: email == null ? null : email.trim().toLowerCase(),
      phone: str(d.phone),
      phoneVerifiedAt: date(d.phoneVerifiedAt),
      activationTokenHash: str(d.activationTokenHash),
      activationTokenExpiresAt: date(d.activationTokenExpiresAt),
      activationCheckoutId: str(d.activationCheckoutId),
      company: str(d.company),
      territory: str(d.territory),
      products: strArray(d.products),
      availability: jsonOrNull(d.availability),
      availabilityOverrides: jsonOrNull(d.availabilityOverrides),
      internalNotes: jsonOrNull(d.internalNotes),
      performanceTotalVisits: int(perf.totalVisits),
      performanceCompletedVisits: int(perf.completedVisits),
      performanceCancelledVisits: int(perf.cancelledVisits),
      performanceLastUpdated: date(perf.lastUpdated),
      title: str(d.title),
      bio: str(d.bio),
      status: str(d.status) ?? 'inactive',
      inviteDeferred: bool(d.inviteDeferred),
      isActivated: d.isActivated === true,
      activationDate: date(d.activationDate),
      paymentStatus: str(d.paymentStatus) ?? 'pending',
      paymentDate: date(d.paymentDate),
      paymentAmount: num(d.paymentAmount),
      paymentMethod: str(d.paymentMethod),
      paymentReference: str(d.paymentReference),
      subscriptionBillingCycle: str(sub.billingCycle),
      subscriptionPlan: str(sub.plan),
      subscriptionExpiresAt: date(sub.expiresAt),
      subscriptionLastPaymentId: str(sub.lastPaymentId),
      teamId: oid(d.teamId),
      teamInviteTeamId: oid(invite.teamId),
      teamInviteInvitedBy: oid(invite.invitedBy),
      teamInviteInvitedAt: date(invite.invitedAt),
      lastLogin: date(d.lastLogin),
      profileImage: str(d.profileImage),
      notificationsEnabled: bool(d.notificationsEnabled),
      emailNotifications: bool(d.emailNotifications),
      ...stamps(d),
    }]];
    for (const tenantId of oids(d.tenantIds)) out.push([repTenants, { repId: id, tenantId }]);
    for (const { p, position } of paymentEntries(sub.paymentHistory)) {
      out.push([medicalRepresentativePayments, {
        id: oid(p._id) ?? childId(id, 'payment', position),
        repId: id,
        position,
        paymentId: str(p.paymentId),
        amount: num(p.amount),
        billingCycle: str(p.billingCycle),
        plan: str(p.plan),
        paidAt: date(p.paidAt) ?? stamps(d).createdAt,
      }]);
    }
    return out;
  },
};

/** Products that still exist. Null until prepare() runs: then nothing is left out. */
let productIds: Set<string> | null = null;

export const medicalRepresentativeVisitTransform: Transform = {
  collection: 'medicalrepresentativevisits',
  tables: [medicalRepresentativeVisits, medicalRepresentativeVisitProducts],
  async prepare(mongo) {
    productIds = new Set((await mongo.collection('products').find({}, { projection: { _id: 1 } }).toArray()).map((p) => String(p._id)));
  },
  map(d) {
    const id = docId(d);
    const out: Out = [[medicalRepresentativeVisits, {
      id,
      tenantId: oid(d.tenantId),
      userId: oid(d.userId),
      medicalRepresentativeId: oid(d.medicalRepresentativeId),
      clinicId: oid(d.clinicId),
      linkedClinicId: oid(d.linkedClinicId),
      clinicName: str(d.clinicName),
      clinicLocation: str(d.clinicLocation),
      purpose: str(d.purpose),
      date: date(d.date),
      time: str(d.time),
      duration: int(d.duration),
      status: str(d.status) ?? 'scheduled',
      notes: str(d.notes),
      clinicNote: str(d.clinicNote),
      respondedBy: oid(d.respondedBy),
      respondedAt: date(d.respondedAt),
      checkedInAt: date(d.checkedInAt),
      checkedInBy: oid(d.checkedInBy),
      cancelledBy: str(d.cancelledBy),
      reminderSentAt: date(d.reminderSentAt),
      aiBrief: jsonOrNull(d.aiBrief), // generatedAt: Date -> ISO string
      ...stamps(d),
    }]];
    oids(d.productIds).forEach((productId, position) => {
      // A product deleted since the visit: Mongo's populate already left it out on every screen.
      if (productIds && !productIds.has(productId)) return;
      out.push([medicalRepresentativeVisitProducts, { visitId: id, productId, position }]);
    });
    return out;
  },
};

export const repTeamTransform: Transform = {
  collection: 'repteams',
  tables: [repTeams, repTeamManagers, repTeamPayments],
  map(d) {
    const id = docId(d);
    const sub = d.subscription ?? {};
    const out: Out = [[repTeams, {
      id,
      name: str(d.name),
      subscriptionSeats: int(sub.seats),
      subscriptionBillingCycle: str(sub.billingCycle),
      subscriptionExpiresAt: date(sub.expiresAt),
      subscriptionLastPaymentId: str(sub.lastPaymentId),
      ...stamps(d),
    }]];
    oids(d.managerUserIds).forEach((userId, position) => {
      out.push([repTeamManagers, { teamId: id, userId, position }]);
    });
    for (const { p, position } of paymentEntries(sub.paymentHistory)) {
      out.push([repTeamPayments, {
        id: oid(p._id) ?? childId(id, 'payment', position),
        teamId: id,
        position,
        paymentId: str(p.paymentId),
        amount: num(p.amount),
        seats: int(p.seats),
        billingCycle: str(p.billingCycle),
        paidAt: date(p.paidAt) ?? stamps(d).createdAt,
      }]);
    }
    return out;
  },
};

export const repReferralCodeTransform: Transform = {
  collection: 'repreferralcodes',
  tables: [repReferralCodes],
  map(d) {
    return [[repReferralCodes, {
      id: docId(d),
      code: str(d.code),
      repId: oid(d.repId),
      source: str(d.source),
      status: str(d.status) ?? 'active',
      label: str(d.label),
      maxUses: int(d.maxUses),
      uses: int(d.uses) ?? 0,
      expiresAt: date(d.expiresAt),
      createdBy: str(d.createdBy),
      disabledAt: date(d.disabledAt),
      ...stamps(d),
    }]];
  },
};

export const repAiUsageTransform: Transform = {
  collection: 'repaiusages',
  tables: [repAiUsages],
  map(d) {
    return [[repAiUsages, {
      id: docId(d),
      userId: oid(d.userId),
      month: str(d.month),
      actions: int(d.actions) ?? 0,
      byFeature: json(d.byFeature) ?? {}, // minimize:false: {} stays {}
      inputTokens: int(d.inputTokens) ?? 0,
      outputTokens: int(d.outputTokens) ?? 0,
      ...stamps(d),
    }]];
  },
};

export const repAppSignupTransform: Transform = {
  collection: 'repappsignups',
  tables: [repAppSignups],
  map(d) {
    // Expired rows are copied as they are; the TTL cleanup cron deletes them.
    return [[repAppSignups, {
      id: docId(d),
      email: str(d.email),
      tokenHash: str(d.tokenHash),
      fields: json(d.fields),
      phoneE164: str(d.phoneE164),
      emailCodeHash: str(d.emailCodeHash),
      emailCodeExpiresAt: date(d.emailCodeExpiresAt),
      emailCodeAttempts: int(d.emailCodeAttempts) ?? 0,
      emailVerifiedAt: date(d.emailVerifiedAt),
      phoneVerifiedAt: date(d.phoneVerifiedAt),
      decoy: bool(d.decoy),
      expiresAt: date(d.expiresAt),
      ...stamps(d),
    }]];
  },
};

export const repAccessRequestTransform: Transform = {
  collection: 'repaccessrequests',
  tables: [repAccessRequests],
  map(d) {
    return [[repAccessRequests, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      medicalRepresentativeId: oid(d.medicalRepresentativeId),
      userId: oid(d.userId),
      repName: str(d.repName),
      repCompany: str(d.repCompany),
      message: str(d.message),
      status: str(d.status) ?? 'pending',
      clinicNote: str(d.clinicNote),
      respondedAt: date(d.respondedAt),
      respondedBy: oid(d.respondedBy),
      ...stamps(d),
    }]];
  },
};

export const repDeliveryTransform: Transform = {
  collection: 'repdeliveries',
  tables: [repDeliveries, repDeliveryLines],
  map(d) {
    const id = docId(d);
    const out: Out = [[repDeliveries, {
      id,
      tenantId: oid(d.tenantId),
      userId: oid(d.userId),
      medicalRepresentativeId: oid(d.medicalRepresentativeId),
      repName: str(d.repName),
      repCompany: str(d.repCompany),
      clinicId: oid(d.clinicId),
      clinicName: str(d.clinicName),
      visitId: oid(d.visitId),
      kind: str(d.kind),
      note: str(d.note),
      status: str(d.status) ?? 'pending',
      clinicNote: str(d.clinicNote),
      respondedAt: date(d.respondedAt),
      respondedBy: oid(d.respondedBy),
      ...stamps(d),
    }]];
    (Array.isArray(d.lines) ? d.lines : []).forEach((l: any, position: number) => {
      out.push([repDeliveryLines, {
        id: oid(l._id) ?? childId(id, 'line', position),
        deliveryId: id,
        position,
        productId: oid(l.productId),
        productName: str(l.productName),
        strength: str(l.strength),
        quantity: int(l.quantity),
        unit: str(l.unit),
        lotNumber: str(l.lotNumber),
        expiryDate: date(l.expiryDate),
        packSize: jsonOrNull(l.packSize),
        receivedQuantity: int(l.receivedQuantity),
        unitsPerPack: int(l.unitsPerPack),
        stockQuantity: int(l.stockQuantity),
        inventoryItemId: oid(l.inventoryItemId),
      }]);
    });
    return out;
  },
};

export const repStockLinkTransform: Transform = {
  collection: 'repstocklinks',
  tables: [repStockLinks],
  map(d) {
    return [[repStockLinks, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      productId: oid(d.productId),
      deliveryUnit: str(d.deliveryUnit),
      inventoryItemId: oid(d.inventoryItemId),
      unitsPerPack: int(d.unitsPerPack),
      updatedBy: oid(d.updatedBy),
      ...stamps(d),
    }]];
  },
};

// 'repsignups' is the retired RepSignup model (web sign-up, removed 2026-11-14): no schema, not copied (NOT_COPIED in ../lib.ts).
export const repsTransforms: Transform[] = [
  medicalRepresentativeTransform,
  medicalRepresentativeVisitTransform,
  repTeamTransform,
  repReferralCodeTransform,
  repAiUsageTransform,
  repAppSignupTransform,
  repAccessRequestTransform,
  repDeliveryTransform,
  repStockLinkTransform,
];
