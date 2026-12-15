import { createHash } from 'crypto';
import type { Transform } from '../lib';
import {
  activationCodes,
  voucherPurchases,
  emcrAccessRequests,
  emcrAccountDependents,
  emcrAccounts,
  emcrInviteDependents,
  emcrInvites,
  healthSummaryShareLinks,
  mobileDevices,
  patientAttachments,
  patientGuardians,
  patientMessages,
  patientNotes,
  patientPreExistingConditions,
  patients,
  patientTenants,
  surveys,
  voucherBatches,
  waitlistEntries,
} from '../../../lib/db/schema';
import {
  RejectDoc, bool, date, docId, int, json, jsonOrNull, num, oid, oids, stamps, str, strArray, type Doc, type Out,
} from '../lib';

/**
 * Transforms for docs/postgres-migration/patients.md. Not copied: the standalone `attachments`
 * collection (AttachmentSchema is only used embedded; see patient_attachments).
 */

/** Id for a child row whose subdocument has no _id (`_id: false`): stable across runs, so
 *  verify can find the row again. */
function childId(sub: Doc, parentId: string, kind: string, index: number): string {
  const derived = () => createHash('md5').update(`${parentId}:${kind}:${index}`).digest('hex').slice(0, 24);
  const own = oid(sub._id);
  if (!own) return derived();
  // A subdocument copied from another record (the eMCR demo patient's conditions) keeps the
  // original's _id, which would collide on the primary key: the second one gets a derived id.
  const seen = seenChildIds.get(kind) ?? seenChildIds.set(kind, new Set()).get(kind)!;
  if (seen.has(own)) return derived();
  seen.add(own);
  return own;
}
const seenChildIds = new Map<string, Set<string>>();

/** A required value with no Mongoose default: reject the document by name instead of letting
 *  Postgres refuse the row with a bare NOT NULL error (and keep verify's counts honest). */
function need<T>(value: T | null, field: string): T {
  if (value == null) throw new RejectDoc(`missing required ${field}`);
  return value;
}

/** Typos like year 20225 are real data errors (Postgres can't take them through the driver):
 *  reject the record by name so someone fixes it in Mongo. */
function birthDate(v: unknown): Date {
  const d = need(date(v), 'dateOfBirth');
  if (d.getUTCFullYear() > 9999) throw new RejectDoc(`dateOfBirth out of range: ${d.toISOString()}`);
  return d;
}

function patientSex(v: unknown): string {
  const s = need(str(v), 'sex');
  if (!['male', 'female', 'other'].includes(s)) throw new RejectDoc(`sex not in enum: ${s}`);
  return s;
}

export const patientTransform: Transform = {
  collection: 'patients',
  tables: [patients, patientTenants, patientGuardians, patientPreExistingConditions, patientAttachments],
  map(d) {
    const id = docId(d);
    const { createdAt } = stamps(d);
    const address = d.address ?? {};
    const contacts = d.contacts ?? {};
    const identifiers = d.identifiers ?? {};
    const flags = d.segmentFlags ?? {};
    const social = d.socialHistory ?? {};
    const out: Out = [[patients, {
      id,
      patientCode: str(d.patientCode),
      firstName: str(d.firstName),
      middleName: str(d.middleName),
      lastName: str(d.lastName),
      suffix: str(d.suffix),
      dateOfBirth: birthDate(d.dateOfBirth),
      sex: patientSex(d.sex),
      civilStatus: str(d.civilStatus),
      nationality: str(d.nationality),
      occupation: str(d.occupation),
      email: str(d.email),
      phone: str(d.phone),
      contactsPhone: str(contacts.phone),
      contactsEmail: str(contacts.email),
      contactsAddress: str(contacts.address),
      addressStreet: str(address.street),
      addressCity: str(address.city),
      addressState: str(address.state),
      addressZipCode: str(address.zipCode),
      emergencyContact: jsonOrNull(d.emergencyContact),
      identifiersPhilHealth: str(identifiers.philHealth),
      identifiersGovId: str(identifiers.govId),
      identifiersOther: jsonOrNull(identifiers.other),
      medicalHistory: str(d.medicalHistory) ?? '',
      // entries are strings or {substance, reaction, severity}: stored as-is
      allergies: json(d.allergies ?? []),
      immunizations: json(d.immunizations ?? []),
      // Mongoose defaults each of smoker/alcohol/drugs to 'unknown'
      socialHistory: json({
        ...social,
        smoker: social.smoker ?? 'unknown',
        alcohol: social.alcohol ?? 'unknown',
        drugs: social.drugs ?? 'unknown',
      }),
      familyHistory: jsonOrNull(d.familyHistory),
      discountEligibility: jsonOrNull(d.discountEligibility),
      profileImage: str(d.profileImage),
      password: str(d.password),
      otp: str(d.otp),
      otpExpiry: date(d.otpExpiry),
      otpAttempts: int(d.otpAttempts) ?? 0,
      sessionVersion: int(d.sessionVersion) ?? 0,
      revokedSessions: jsonOrNull(d.revokedSessions),
      loginQrTokenHash: str(d.loginQrTokenHash),
      loginQrTokenExpiry: date(d.loginQrTokenExpiry),
      loginQrTenantId: oid(d.loginQrTenantId),
      passwordTenantId: oid(d.passwordTenantId),
      accountId: oid(d.accountId),
      selfRegistered: bool(d.selfRegistered),
      readNotificationIds: strArray(d.readNotificationIds) ?? [],
      active: bool(d.active) ?? true,
      tags: strArray(d.tags) ?? [],
      segmentIsVIP: flags.isVIP === true,
      segmentIsHighRisk: flags.isHighRisk === true,
      segmentIsHighUtilizer: flags.isHighUtilizer === true,
      segmentHasRecurringNoShow: flags.hasRecurringNoShow === true,
      segmentIsPendingVerification: flags.isPendingVerification === true,
      segmentHasOutstandingBalance: flags.hasOutstandingBalance === true,
      lastBirthdayGreetingAt: date(d.lastBirthdayGreetingAt),
      emcrInstructionsSentAt: date(d.emcrInstructionsSentAt),
      lastHealthReminderAt: date(d.lastHealthReminderAt),
      reengagementSentAt: date(d.reengagementSentAt),
      appointmentRestriction: str(d.appointmentRestriction),
      restrictionAppliedAt: date(d.restrictionAppliedAt),
      noShowNotifiedCount: int(d.noShowNotifiedCount),
      ...stamps(d),
    }]];

    // tenantIds[] (deduped, first occurrence wins); legacy docs may carry a single tenantId instead.
    let tenantIds = oids(d.tenantIds);
    if (!tenantIds.length && oid(d.tenantId)) tenantIds = [oid(d.tenantId)!];
    tenantIds.forEach((tenantId, position) => out.push([patientTenants, { patientId: id, tenantId, position }]));

    (Array.isArray(d.guardians) ? d.guardians : []).forEach((g: Doc, index: number) => {
      out.push([patientGuardians, {
        id: childId(g, id, 'guardians', index), // subdocs were _id: false
        patientId: id,
        guardianPatientId: oid(g.patient),
        relationship: str(g.relationship),
        source: str(g.source),
        tenantId: oid(g.tenantId),
        addedById: oid(g.addedBy),
        addedAt: date(g.addedAt) ?? createdAt,
      }]);
    });

    (Array.isArray(d.preExistingConditions) ? d.preExistingConditions : []).forEach((c: Doc, position: number) => {
      out.push([patientPreExistingConditions, {
        id: childId(c, id, 'preExistingConditions', position),
        patientId: id,
        position,
        condition: str(c.condition),
        diagnosisDate: date(c.diagnosisDate),
        status: str(c.status) ?? 'active',
        notes: str(c.notes),
      }]);
    });

    (Array.isArray(d.attachments) ? d.attachments : []).forEach((a: Doc, position: number) => {
      out.push([patientAttachments, {
        id: childId(a, id, 'attachments', position),
        patientId: id,
        position,
        filename: str(a.filename),
        contentType: str(a.contentType),
        size: int(a.size),
        url: str(a.url),
        gridFsId: oid(a.gridFsId),
        uploadedById: oid(a.uploadedBy),
        tenantId: oid(a.tenantId),
        uploadDate: date(a.uploadDate) ?? createdAt,
        notes: str(a.notes),
      }]);
    });
    return out;
  },
};

export const patientNoteTransform: Transform = {
  collection: 'patientnotes',
  tables: [patientNotes],
  map(d) {
    const author = d.author ?? {};
    return [[patientNotes, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      patientId: oid(d.patient),
      authorUserId: oid(author.userId),
      authorName: str(author.name),
      authorRole: str(author.role),
      content: str(d.content),
      visibility: str(d.visibility) ?? 'internal',
      priority: str(d.priority) ?? 'normal',
      tags: strArray(d.tags) ?? [],
      attachments: jsonOrNull(d.attachments),
      ...stamps(d),
    }]];
  },
};

export const patientMessageTransform: Transform = {
  collection: 'patientmessages',
  tables: [patientMessages],
  map(d) {
    return [[patientMessages, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      patientId: oid(d.patient),
      kind: str(d.kind) ?? 'message',
      title: str(d.title),
      message: str(d.message),
      sender: json(d.sender),
      batchId: str(d.batchId),
      ...stamps(d),
    }]];
  },
};

export const emcrAccountTransform: Transform = {
  collection: 'emcraccounts',
  tables: [emcrAccounts, emcrAccountDependents],
  map(d) {
    const id = docId(d);
    const { createdAt } = stamps(d);
    const activation = d.activation ?? {};
    const out: Out = [[emcrAccounts, {
      id,
      phone: str(d.phone),
      selfPatientId: oid(d.selfPatientId),
      otp: str(d.otp),
      otpExpiry: date(d.otpExpiry),
      otpAttempts: int(d.otpAttempts) ?? 0,
      password: str(d.password),
      passwordSetAt: date(d.passwordSetAt),
      passwordSetBy: str(d.passwordSetBy),
      mustChangePassword: bool(d.mustChangePassword),
      passwordTenantId: oid(d.passwordTenantId),
      loginId: str(d.loginId),
      termsAcceptedAt: date(d.termsAcceptedAt),
      activationPlan: str(activation.plan),
      activationActivatedAt: date(activation.activatedAt),
      activationExpiresAt: date(activation.expiresAt),
      activationRemindersSent: strArray(activation.remindersSent),
      activationHistory: json(d.activationHistory ?? []),
      disabled: bool(d.disabled),
      sessionVersion: int(d.sessionVersion) ?? 0,
      ...stamps(d),
    }]];
    (Array.isArray(d.dependents) ? d.dependents : []).forEach((dep: Doc, position: number) => {
      out.push([emcrAccountDependents, {
        id: childId(dep, id, 'dependents', position), // subdocs were _id: false
        accountId: id,
        position,
        patientId: oid(dep.patientId),
        relationship: str(dep.relationship),
        source: str(dep.source),
        tenantId: oid(dep.tenantId),
        addedAt: date(dep.addedAt) ?? createdAt,
      }]);
    });
    return out;
  },
};

export const emcrInviteTransform: Transform = {
  collection: 'emcrinvites',
  tables: [emcrInvites, emcrInviteDependents],
  map(d) {
    const id = docId(d);
    const out: Out = [[emcrInvites, {
      id,
      codeHash: str(d.codeHash),
      tenantId: oid(d.tenantId),
      mode: str(d.mode),
      patientId: oid(d.patientId),
      relationship: str(d.relationship),
      phone: str(d.phone),
      channel: str(d.channel),
      issuedById: oid(d.issuedBy),
      expiresAt: date(d.expiresAt),
      usedAt: date(d.usedAt),
      usedByAccountId: oid(d.usedByAccount),
      revokedAt: date(d.revokedAt),
      ...stamps(d),
    }]];
    for (const patientId of oids(d.dependentIds)) out.push([emcrInviteDependents, { inviteId: id, patientId }]);
    return out;
  },
};

export const emcrAccessRequestTransform: Transform = {
  collection: 'emcraccessrequests',
  tables: [emcrAccessRequests],
  map(d) {
    return [[emcrAccessRequests, {
      id: docId(d),
      kind: str(d.kind),
      tenantId: oid(d.tenantId),
      patientId: oid(d.patientId),
      accountId: oid(d.accountId),
      relationship: str(d.relationship),
      firstName: str(d.firstName),
      lastName: str(d.lastName),
      dateOfBirth: date(d.dateOfBirth),
      contactPhone: str(d.contactPhone),
      contactEmail: str(d.contactEmail),
      status: str(d.status) ?? 'pending',
      decidedById: oid(d.decidedBy),
      decidedAt: date(d.decidedAt),
      note: str(d.note),
      termsAcceptedAt: date(d.termsAcceptedAt),
      ...stamps(d),
    }]];
  },
};

export const healthSummaryShareLinkTransform: Transform = {
  collection: 'healthsummarysharelinks',
  tables: [healthSummaryShareLinks],
  map(d) {
    return [[healthSummaryShareLinks, {
      id: docId(d),
      tokenHash: str(d.tokenHash),
      patientId: oid(d.patient),
      tid: oid(d.tid),
      sharedById: oid(d.sharedBy),
      accountId: oid(d.account),
      label: str(d.label),
      expiresAt: date(d.expiresAt),
      revokedAt: date(d.revokedAt),
      accessCount: int(d.accessCount) ?? 0,
      lastAccessedAt: date(d.lastAccessedAt),
      ...stamps(d),
    }]];
  },
};

export const mobileDeviceTransform: Transform = {
  collection: 'mobiledevices',
  tables: [mobileDevices],
  map(d) {
    return [[mobileDevices, {
      id: docId(d),
      patientId: oid(d.patientId),
      userId: oid(d.userId),
      tenantId: oid(d.tenantId),
      deviceId: str(d.deviceId),
      pushToken: str(d.pushToken),
      platform: str(d.platform),
      appVersion: str(d.appVersion),
      pushPrefs: jsonOrNull(d.pushPrefs),
      lastSeenAt: date(d.lastSeenAt) ?? stamps(d).createdAt,
      revokedAt: date(d.revokedAt),
      ...stamps(d),
    }]];
  },
};

export const voucherBatchTransform: Transform = {
  collection: 'voucherbatches',
  tables: [voucherBatches],
  map(d) {
    return [[voucherBatches, {
      id: docId(d),
      batchNumber: str(d.batchNumber),
      tenantId: oid(d.tenantId),
      clinicName: str(d.clinicName),
      plan: str(d.plan) ?? 'basic',
      quantity: int(d.quantity),
      days: int(d.days),
      faceValue: num(d.faceValue),
      wholesalePrice: num(d.wholesalePrice),
      status: str(d.status) ?? 'unpaid',
      paidAt: date(d.paidAt),
      receivedBy: str(d.receivedBy),
      paymentRef: str(d.paymentRef),
      amountReceived: num(d.amountReceived),
      voidedAt: date(d.voidedAt),
      voidReason: str(d.voidReason),
      notes: str(d.notes),
      createdBy: str(d.createdBy),
      ...stamps(d),
    }]];
  },
};

export const activationCodeTransform: Transform = {
  collection: 'activationcodes',
  tables: [activationCodes],
  map(d) {
    return [[activationCodes, {
      id: docId(d),
      codeHash: str(d.codeHash),
      // Required, no default. The dev-db scrub ($unset) strips it locally.
      codeEncrypted: need(str(d.codeEncrypted), 'codeEncrypted'),
      last4: str(d.last4),
      // A clinic voucher has a batch and a clinic; one bought online has a purchase instead.
      batchId: oid(d.purchaseId) ? oid(d.batchId) : need(oid(d.batchId), 'batchId'),
      tenantId: oid(d.purchaseId) ? oid(d.tenantId) : need(oid(d.tenantId), 'tenantId'),
      purchaseId: oid(d.purchaseId),
      status: str(d.status) ?? 'unsold',
      redeemedById: oid(d.redeemedBy),
      redeemedAt: date(d.redeemedAt),
      voidedAt: date(d.voidedAt),
      ...stamps(d),
    }]];
  },
};

/**
 * Online voucher purchases (/voucher). Mongo dropped unpaid ones after 30 days with a TTL index;
 * those already past it are not copied, the rest are deleted by the cleanup cron later.
 */
const PENDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const VOUCHER_COPY_STARTED = Date.now();
export const voucherPurchaseTransform: Transform = {
  collection: 'voucherpurchases',
  tables: [voucherPurchases],
  skip(d) {
    const created = stamps(d).createdAt.getTime();
    return (str(d.status) ?? 'pending') === 'pending' && created < VOUCHER_COPY_STARTED - PENDING_TTL_MS;
  },
  map(d) {
    return [[voucherPurchases, {
      id: docId(d),
      token: need(str(d.token), 'token'),
      email: need(str(d.email)?.trim().toLowerCase() || null, 'email'),
      amount: need(num(d.amount), 'amount'),
      days: need(int(d.days), 'days'),
      status: str(d.status) ?? 'pending',
      codeEncrypted: need(str(d.codeEncrypted), 'codeEncrypted'),
      checkoutSessionId: str(d.checkoutSessionId),
      paymentId: str(d.paymentId),
      paidAmount: num(d.paidAmount),
      paidAt: date(d.paidAt),
      activationCodeId: oid(d.activationCodeId),
      emailedAt: date(d.emailedAt),
      ...stamps(d),
    }]];
  },
};

export const waitlistEntryTransform: Transform = {
  collection: 'waitlistentries',
  tables: [waitlistEntries],
  map(d) {
    return [[waitlistEntries, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      patientId: oid(d.patient),
      doctorId: oid(d.doctor),
      preferredDate: date(d.preferredDate),
      preferredTime: str(d.preferredTime),
      priority: int(d.priority) ?? 0,
      status: str(d.status) ?? 'waiting',
      filledAppointmentId: oid(d.filledAppointmentId),
      filledAt: date(d.filledAt),
      ...stamps(d),
    }]];
  },
};

export const surveyTransform: Transform = {
  collection: 'surveys',
  tables: [surveys],
  map(d) {
    return [[surveys, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      visitId: oid(d.visitId),
      patientId: oid(d.patientId),
      overallRating: int(d.overallRating),
      doctorRating: int(d.doctorRating),
      staffRating: int(d.staffRating),
      facilityRating: int(d.facilityRating),
      waitTimeRating: int(d.waitTimeRating),
      comments: str(d.comments),
      wouldRecommend: bool(d.wouldRecommend),
      submittedAt: date(d.submittedAt) ?? stamps(d).createdAt,
      ipAddress: str(d.ipAddress),
      ...stamps(d),
    }]];
  },
};

export const patientsTransforms: Transform[] = [
  patientTransform,
  patientNoteTransform,
  patientMessageTransform,
  emcrAccountTransform,
  emcrInviteTransform,
  emcrAccessRequestTransform,
  healthSummaryShareLinkTransform,
  mobileDeviceTransform,
  voucherBatchTransform,
  activationCodeTransform,
  voucherPurchaseTransform,
  waitlistEntryTransform,
  surveyTransform,
];
