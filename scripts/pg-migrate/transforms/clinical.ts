import { createHash } from 'crypto';
import {
  appointments,
  clinicalTemplates,
  documentRequests,
  documentSeals,
  documents,
  imaging,
  labResultAttachments,
  labResults,
  prescriptionDispenses,
  prescriptionMedications,
  prescriptions,
  procedures,
  queues,
  referrals,
  visitAttachments,
  visitDiagnoses,
  visitImaging,
  visitLabResults,
  visitPrescriptions,
  visitProcedures,
  visits,
  visitTreatmentMedications,
} from '../../../lib/db/schema';
import {
  bool, date, docId, int, intArray, json, jsonOrNull, num, oid, oids, stamps, str, strArray,
  type Doc, type Out, type Transform,
} from '../lib';

/** Transforms for docs/postgres-migration/clinical.md. */

/**
 * Id for a child row: the subdocument _id when it has one, else (schema `_id: false`, e.g.
 * prescription medications and dispenses) a deterministic md5 of (parent, array name, index), so
 * verify.ts can re-run the transform and find the row. Same formula as the other domains.
 */
function childId(sub: any, parentId: string, kind: string, index: number): string {
  return oid(sub?._id) ?? createHash('md5').update(`${parentId}:${kind}:${index}`).digest('hex').slice(0, 24);
}

/** Clinic-local yyyy-MM-dd strings for `date` columns; anything else -> null. */
const YMD = /^\d{4}-\d{2}-\d{2}$/;
function ymd(v: unknown): string | null {
  return typeof v === 'string' && YMD.test(v) ? v : null;
}

/** Arrays copied whole into jsonb: keep [] as [] (only a missing field is null). */
function jsonArray(v: unknown): unknown {
  return Array.isArray(v) ? json(v) : null;
}

/** Embedded Attachment (models/Attachment.ts) -> attachmentColumns() row. */
function attachmentRow(a: any, parentId: string, kind: string, position: number, parentCreatedAt: Date) {
  return {
    id: childId(a, parentId, kind, position),
    position,
    filename: str(a?.filename),
    contentType: str(a?.contentType),
    size: int(a?.size),
    url: str(a?.url),
    gridFsId: oid(a?.gridFsId),
    uploadedById: oid(a?.uploadedBy),
    tenantId: oid(a?.tenantId),
    uploadDate: date(a?.uploadDate) ?? parentCreatedAt,
    notes: str(a?.notes),
  };
}

function list(v: unknown): any[] {
  return Array.isArray(v) ? v : [];
}

// ---------------------------------------------------------------------------------------------

let doctorIds = new Set<string>();
let userIds = new Set<string>();

function appointmentPeople(d: Doc): { doctorId: string | null; providerId: string | null } {
  const doctorId = oid(d.doctor);
  const providerId = oid(d.provider);
  if (doctorId && !doctorIds.has(doctorId) && userIds.has(doctorId) && (!providerId || providerId === doctorId)) {
    return { doctorId: null, providerId: doctorId }; // local data: 9581 rows, doctor === provider === a staff user
  }
  return { doctorId, providerId };
}

export const appointmentTransform: Transform = {
  collection: 'appointments',
  // Some appointments store a staff USER id in `doctor` (ref Doctor) instead of `provider` (ref User);
  // Mongo's populate shows no doctor for them. Move such ids to provider_id so the FK holds.
  async prepare(mongo) {
    doctorIds = new Set((await mongo.collection('doctors').distinct('_id')).map(String));
    userIds = new Set((await mongo.collection('users').distinct('_id')).map(String));
  },
  tables: [appointments],
  map(d) {
    const id = docId(d);
    return [[appointments, {
      id,
      tenantId: oid(d.tenantId),
      patientId: oid(d.patient),
      ...appointmentPeople(d),
      appointmentCode: str(d.appointmentCode),
      appointmentDate: date(d.appointmentDate),
      appointmentTime: str(d.appointmentTime),
      scheduledAt: date(d.scheduledAt),
      duration: int(d.duration) ?? 30,
      status: str(d.status) ?? 'scheduled',
      isWalkIn: bool(d.isWalkIn) ?? false,
      queueNumber: int(d.queueNumber),
      estimatedWaitTime: int(d.estimatedWaitTime),
      queueId: oid(d.queueId),
      room: str(d.room),
      modality: str(d.modality) ?? 'in-person',
      teleconsultRoomName: str(d.teleconsult?.roomName),
      reason: str(d.reason),
      notes: str(d.notes) ?? '',
      createdById: oid(d.createdBy),
      archived: bool(d.archived),
      archivedAt: date(d.archivedAt),
      reminderSentAt: date(d.reminderSentAt),
      reminderClaimedAt: date(d.reminderClaimedAt),
      insuranceCheckedAt: date(d.insuranceCheckedAt),
      recurringParentId: oid(d.recurringParentId),
      recurringOccurrenceDate: ymd(d.recurringOccurrenceDate),
      waitlistProcessedAt: date(d.waitlistProcessedAt),
      waitlistFilledById: oid(d.waitlistFilledBy),
      ...stamps(d),
    }]];
  },
};

export const visitTransform: Transform = {
  collection: 'visits',
  tables: [
    visits, visitDiagnoses, visitTreatmentMedications, visitAttachments,
    visitPrescriptions, visitLabResults, visitImaging, visitProcedures,
  ],
  map(d) {
    const id = docId(d);
    const ts = stamps(d);
    const tp = d.treatmentPlan ?? {};
    const fu = tp.followUp ?? {};
    const out: Out = [[visits, {
      id,
      tenantId: oid(d.tenantId),
      patientId: oid(d.patient),
      visitCode: str(d.visitCode),
      date: date(d.date) ?? ts.createdAt,
      providerId: oid(d.provider),
      contentAuthorId: oid(d.contentAuthor),
      visitType: str(d.visitType) ?? 'consultation',
      chiefComplaint: str(d.chiefComplaint),
      historyOfPresentIllness: str(d.historyOfPresentIllness),
      admittingImpression: str(d.admittingImpression),
      vitals: jsonOrNull(d.vitals),
      physicalExam: jsonOrNull(d.physicalExam),
      assessment: str(d.assessment),
      plan: str(d.plan),
      soapNotes: jsonOrNull(d.soapNotes),
      treatmentPlanProcedures: jsonOrNull(tp.procedures),
      treatmentPlanLifestyle: jsonOrNull(tp.lifestyle),
      treatmentPlanFollowUpDate: date(fu.date),
      treatmentPlanFollowUpInstructions: str(fu.instructions),
      treatmentPlanFollowUpReminderSent: bool(fu.reminderSent) ?? false,
      digitalSignature: jsonOrNull(d.digitalSignature),
      notes: str(d.notes),
      followUpDate: date(d.followUpDate),
      followUpReminderSent: bool(d.followUpReminderSent) ?? false,
      followUpReminderClaimedAt: date(d.followUpReminderClaimedAt),
      followUpAppointmentId: oid(d.followUpAppointmentId),
      feedbackRequested: bool(d.feedbackRequested) ?? false,
      feedbackToken: str(d.feedbackToken),
      status: str(d.status) ?? 'open',
      archived: bool(d.archived),
      archivedAt: date(d.archivedAt),
      ...ts,
    }]];
    list(d.diagnoses).forEach((g: any, position: number) => {
      out.push([visitDiagnoses, {
        id: childId(g, id, 'diagnoses', position),
        visitId: id,
        position,
        code: str(g?.code),
        description: str(g?.description),
        primary: bool(g?.primary) ?? false,
      }]);
    });
    list(tp.medications).forEach((m: any, position: number) => {
      out.push([visitTreatmentMedications, {
        id: childId(m, id, 'treatmentPlan.medications', position),
        visitId: id,
        position,
        name: str(m?.name),
        dosage: str(m?.dosage),
        frequency: str(m?.frequency),
        duration: str(m?.duration),
        quantity: num(m?.quantity),
        instructions: str(m?.instructions),
      }]);
    });
    list(d.attachments).forEach((a: any, position: number) => {
      out.push([visitAttachments, { ...attachmentRow(a, id, 'attachments', position, ts.createdAt), visitId: id }]);
    });
    for (const prescriptionId of oids(d.prescriptions)) out.push([visitPrescriptions, { visitId: id, prescriptionId }]);
    for (const labResultId of oids(d.labsOrdered)) out.push([visitLabResults, { visitId: id, labResultId }]);
    for (const imagingId of oids(d.imagingOrdered)) out.push([visitImaging, { visitId: id, imagingId }]);
    for (const procedureId of oids(d.proceduresPerformed)) out.push([visitProcedures, { visitId: id, procedureId }]);
    return out;
  },
};

export const queueTransform: Transform = {
  collection: 'queues',
  tables: [queues],
  map(d) {
    const id = docId(d);
    const ts = stamps(d);
    return [[queues, {
      id,
      tenantId: oid(d.tenantId),
      queueNumber: str(d.queueNumber),
      queueType: str(d.queueType),
      patientId: oid(d.patient),
      patientName: str(d.patientName),
      appointmentId: oid(d.appointment),
      visitId: oid(d.visit),
      doctorId: oid(d.doctor),
      roomId: oid(d.room),
      status: str(d.status) ?? 'waiting',
      awayReason: str(d.awayReason),
      priority: int(d.priority) ?? 0,
      estimatedWaitTime: int(d.estimatedWaitTime),
      queuedAt: date(d.queuedAt) ?? ts.createdAt,
      calledAt: date(d.calledAt),
      startedAt: date(d.startedAt),
      completedAt: date(d.completedAt),
      checkedIn: bool(d.checkedIn) ?? false,
      checkedInAt: date(d.checkedInAt),
      checkInMethod: str(d.checkInMethod),
      qrCode: str(d.qrCode),
      positionNotified: int(d.positionNotified),
      consultationDuration: int(d.consultationDuration),
      completionNotes: str(d.completionNotes),
      nextAction: str(d.nextAction),
      vitals: jsonOrNull(d.vitals),
      notes: str(d.notes),
      ...ts,
    }]];
  },
};

export const prescriptionTransform: Transform = {
  collection: 'prescriptions',
  tables: [prescriptions, prescriptionMedications, prescriptionDispenses],
  map(d) {
    const id = docId(d);
    const ts = stamps(d);
    const out: Out = [[prescriptions, {
      id,
      tenantId: oid(d.tenantId),
      prescriptionCode: str(d.prescriptionCode),
      visitId: oid(d.visit),
      patientId: oid(d.patient),
      prescribedById: oid(d.prescribedBy),
      contentAuthorId: oid(d.contentAuthor),
      issuedAt: date(d.issuedAt) ?? ts.createdAt,
      notes: str(d.notes),
      status: str(d.status) ?? 'active',
      pharmacyDispenseId: str(d.pharmacyDispenseId),
      digitalSignature: jsonOrNull(d.digitalSignature),
      printable: bool(d.printable) ?? true,
      copies: jsonOrNull(d.copies),
      drugInteractions: jsonOrNull(d.drugInteractions),
      archived: bool(d.archived),
      archivedAt: date(d.archivedAt),
      expiryWarningsSent: intArray(d.expiryWarningsSent),
      refillRemindersSent: intArray(d.refillRemindersSent),
      lastMedicationReminderSlot: str(d.lastMedicationReminderSlot),
      ...ts,
    }]];
    // position = original array index: dispense items[].medicationIndex points at it. Never skip
    // or re-number an element here (a bad element is rejected by Postgres instead).
    list(d.medications).forEach((m: any, position: number) => {
      out.push([prescriptionMedications, {
        id: childId(m, id, 'medications', position),
        prescriptionId: id,
        position,
        medicineId: oid(m?.medicineId),
        name: str(m?.name),
        genericName: str(m?.genericName),
        form: str(m?.form),
        strength: str(m?.strength),
        dose: str(m?.dose),
        route: str(m?.route),
        frequency: str(m?.frequency),
        durationDays: int(m?.durationDays),
        quantity: num(m?.quantity),
        instructions: str(m?.instructions),
        calculatedDosage: jsonOrNull(m?.calculatedDosage),
      }]);
    });
    list(d.pharmacyDispenses).forEach((p: any, position: number) => {
      out.push([prescriptionDispenses, {
        id: childId(p, id, 'pharmacyDispenses', position),
        prescriptionId: id,
        position,
        pharmacyId: str(p?.pharmacyId),
        pharmacyName: str(p?.pharmacyName),
        dispensedAt: date(p?.dispensedAt),
        dispensedBy: str(p?.dispensedBy),
        quantityDispensed: num(p?.quantityDispensed),
        items: jsonArray(p?.items),
        notes: str(p?.notes),
        trackingNumber: str(p?.trackingNumber),
      }]);
    });
    return out;
  },
};

export const labResultTransform: Transform = {
  collection: 'labresults',
  tables: [labResults, labResultAttachments],
  map(d) {
    const id = docId(d);
    const ts = stamps(d);
    const req = d.request ?? {};
    const tpl = d.thirdPartyLab && typeof d.thirdPartyLab === 'object' ? d.thirdPartyLab : null;
    const out: Out = [[labResults, {
      id,
      tenantId: oid(d.tenantId),
      visitId: oid(d.visit),
      patientId: oid(d.patient),
      orderedById: oid(d.orderedBy),
      orderDate: date(d.orderDate) ?? ts.createdAt,
      requestCode: str(d.requestCode),
      orderCode: str(d.orderCode),
      requestTestType: str(req.testType),
      requestTestCode: str(req.testCode),
      requestDescription: str(req.description),
      requestUrgency: str(req.urgency) ?? 'routine',
      requestSpecialInstructions: str(req.specialInstructions),
      requestFastingRequired: bool(req.fastingRequired) ?? false,
      requestPreparationNotes: str(req.preparationNotes),
      // request.clinicalIndication (undeclared in the model) has no column and is dropped.
      thirdPartyLabName: str(tpl?.labName),
      thirdPartyLabId: str(tpl?.labId),
      thirdPartyLabCode: str(tpl?.labCode),
      // Subdocument defaults, which Mongoose filled in on read whenever thirdPartyLab was set.
      thirdPartyIntegrationType: str(tpl?.integrationType) ?? (tpl ? 'manual' : null),
      thirdPartyApiEndpoint: str(tpl?.apiEndpoint),
      thirdPartyApiKey: str(tpl?.apiKey),
      thirdPartyExternalRequestId: str(tpl?.externalRequestId),
      thirdPartyExternalResultId: str(tpl?.externalResultId),
      thirdPartyStatus: str(tpl?.status) ?? (tpl ? 'pending' : null),
      thirdPartySentAt: date(tpl?.sentAt),
      thirdPartyReceivedAt: date(tpl?.receivedAt),
      thirdPartyErrorMessage: str(tpl?.errorMessage),
      results: jsonOrNull(d.results),
      resultDate: date(d.resultDate),
      interpretation: str(d.interpretation),
      referenceRanges: jsonOrNull(d.referenceRanges),
      abnormalFlags: jsonOrNull(d.abnormalFlags), // BSON Map -> plain object
      status: str(d.status) ?? 'ordered',
      receivedById: oid(d.receivedBy),
      receivedAt: date(d.receivedAt),
      performedById: oid(d.performedBy),
      reviewedById: oid(d.reviewedBy),
      reviewedAt: date(d.reviewedAt),
      awaitingReview: bool(d.awaitingReview),
      resultsInNoticeAt: date(d.resultsInNoticeAt),
      notificationSent: bool(d.notificationSent) ?? false,
      notificationClaimedAt: date(d.notificationClaimedAt),
      notificationSentAt: date(d.notificationSentAt),
      notificationMethod: str(d.notificationMethod),
      notificationAttempts: int(d.notificationAttempts),
      notificationFailedAt: date(d.notificationFailedAt),
      archived: bool(d.archived),
      archivedAt: date(d.archivedAt),
      ...ts,
    }]];
    list(d.attachments).forEach((a: any, position: number) => {
      out.push([labResultAttachments, { ...attachmentRow(a, id, 'attachments', position, ts.createdAt), labResultId: id }]);
    });
    return out;
  },
};

export const imagingTransform: Transform = {
  collection: 'imagings',
  tables: [imaging],
  map(d) {
    const id = docId(d);
    const ts = stamps(d);
    return [[imaging, {
      id,
      tenantId: oid(d.tenantId),
      visitId: oid(d.visit),
      patientId: oid(d.patient),
      orderedById: oid(d.orderedBy),
      modality: str(d.modality),
      bodyPart: str(d.bodyPart),
      orderDate: date(d.orderDate) ?? ts.createdAt,
      findings: str(d.findings),
      impression: str(d.impression),
      images: jsonArray(d.images),
      status: str(d.status) ?? 'ordered',
      reportedById: oid(d.reportedBy),
      reportedAt: date(d.reportedAt),
      ...ts,
    }]];
  },
};

export const procedureTransform: Transform = {
  collection: 'procedures',
  tables: [procedures],
  map(d) {
    const id = docId(d);
    const ts = stamps(d);
    return [[procedures, {
      id,
      tenantId: oid(d.tenantId),
      visitId: oid(d.visit),
      patientId: oid(d.patient),
      type: str(d.type),
      performedById: oid(d.performedBy),
      date: date(d.date) ?? ts.createdAt,
      details: str(d.details),
      outcome: str(d.outcome),
      attachments: jsonArray(d.attachments),
      ...ts,
    }]];
  },
};

export const referralTransform: Transform = {
  collection: 'referrals',
  tables: [referrals],
  map(d) {
    const id = docId(d);
    const ts = stamps(d);
    const contact = d.referringContact ?? {};
    const fb = d.feedback ?? {};
    return [[referrals, {
      id,
      tenantId: oid(d.tenantId),
      referralCode: str(d.referralCode),
      type: str(d.type),
      referringDoctorId: oid(d.referringDoctor),
      referringPatientId: oid(d.referringPatient),
      referringClinic: str(d.referringClinic),
      referringContactName: str(contact.name),
      referringContactPhone: str(contact.phone),
      referringContactEmail: str(contact.email),
      receivingDoctorId: oid(d.receivingDoctor),
      receivingClinic: str(d.receivingClinic),
      patientId: oid(d.patient),
      reason: str(d.reason),
      urgency: str(d.urgency) ?? 'routine',
      specialty: str(d.specialty),
      notes: str(d.notes),
      chiefComplaint: str(d.chiefComplaint),
      diagnosis: str(d.diagnosis),
      relevantHistory: str(d.relevantHistory),
      medications: strArray(d.medications),
      attachments: jsonArray(d.attachments),
      status: str(d.status) ?? 'pending',
      referredDate: date(d.referredDate) ?? ts.createdAt,
      acceptedDate: date(d.acceptedDate),
      completedDate: date(d.completedDate),
      declinedDate: date(d.declinedDate),
      declinedReason: str(d.declinedReason),
      visitId: oid(d.visit),
      appointmentId: oid(d.appointment),
      followUpRequired: bool(d.followUpRequired) ?? false,
      followUpDate: date(d.followUpDate),
      followUpNotes: str(d.followUpNotes),
      followUpReminderSentAt: date(d.followUpReminderSentAt),
      escalationSentAt: date(d.escalationSentAt),
      feedbackRating: int(fb.rating),
      feedbackComments: str(fb.comments),
      feedbackSubmittedById: oid(fb.submittedBy),
      feedbackSubmittedAt: date(fb.submittedAt),
      ...ts,
    }]];
  },
};

export const documentTransform: Transform = {
  collection: 'documents',
  tables: [documents],
  map(d) {
    const id = docId(d);
    const ts = stamps(d);
    const mc = d.medicalCertificate ?? {};
    return [[documents, {
      id,
      tenantId: oid(d.tenantId),
      documentCode: str(d.documentCode),
      title: str(d.title),
      description: str(d.description),
      category: str(d.category),
      documentType: str(d.documentType),
      filename: str(d.filename),
      originalFilename: str(d.originalFilename),
      contentType: str(d.contentType),
      size: int(d.size), // required in Mongoose; a missing size is rejected, not invented
      url: str(d.url),
      thumbnailUrl: str(d.thumbnailUrl),
      patientId: oid(d.patient),
      visitId: oid(d.visit),
      appointmentId: oid(d.appointment),
      labResultId: oid(d.labResult),
      invoiceId: oid(d.invoice),
      tags: strArray(d.tags),
      scanned: bool(d.scanned) ?? false,
      ocrText: str(d.ocrText),
      expiryDate: date(d.expiryDate),
      expiryAlertsSent: intArray(d.expiryAlertsSent),
      metadata: jsonOrNull(d.metadata),
      referral: jsonOrNull(d.referral),
      imaging: jsonOrNull(d.imaging),
      medicalCertificateIssueDate: date(mc.issueDate),
      medicalCertificateValidUntil: date(mc.validUntil),
      medicalCertificatePurpose: str(mc.purpose),
      medicalCertificateRestrictions: str(mc.restrictions),
      labResultMetadata: jsonOrNull(d.labResultMetadata),
      uploadedById: oid(d.uploadedBy),
      uploadDate: date(d.uploadDate) ?? ts.createdAt,
      lastModifiedById: oid(d.lastModifiedBy),
      lastModifiedDate: date(d.lastModifiedDate),
      status: str(d.status) ?? 'active',
      isConfidential: bool(d.isConfidential) ?? false,
      notes: str(d.notes),
      ...ts,
    }]];
  },
};

export const documentRequestTransform: Transform = {
  collection: 'documentrequests',
  tables: [documentRequests],
  map(d) {
    const id = docId(d);
    return [[documentRequests, {
      id,
      tenantId: oid(d.tenantId),
      patientId: oid(d.patient),
      kind: str(d.kind),
      requestCode: str(d.requestCode),
      purpose: str(d.purpose),
      purposeNote: str(d.purposeNote),
      visitId: oid(d.visit),
      periodFrom: ymd(d.periodFrom),
      periodTo: ymd(d.periodTo),
      abstract: jsonOrNull(d.abstract),
      abstractAuthorId: oid(d.abstractAuthor),
      abstractSavedAt: date(d.abstractSavedAt),
      status: str(d.status) ?? 'pending',
      decidedById: oid(d.decidedBy),
      decidedAt: date(d.decidedAt),
      decisionNote: str(d.decisionNote),
      cutoff: date(d.cutoff),
      availableUntil: date(d.availableUntil),
      downloadCount: int(d.downloadCount) ?? 0,
      lastDownloadedAt: date(d.lastDownloadedAt),
      ...stamps(d),
    }]];
  },
};

export const documentSealTransform: Transform = {
  collection: 'documentseals',
  tables: [documentSeals],
  map(d) {
    const id = docId(d);
    return [[documentSeals, {
      id,
      tenantId: oid(d.tenantId),
      serial: str(d.serial),
      documentType: str(d.documentType),
      documentId: oid(d.documentId), // polymorphic, no FK
      documentCode: str(d.documentCode),
      copyType: str(d.copyType) ?? 'original',
      printNumber: int(d.printNumber) ?? 1,
      contentHash: str(d.contentHash),
      signature: str(d.signature),
      issuedAt: date(d.issuedAt),
      issuedById: oid(d.issuedBy),
      issuedByName: str(d.issuedByName),
      ipAddress: str(d.ipAddress),
      userAgent: str(d.userAgent),
      verificationCount: int(d.verificationCount) ?? 0,
      lastVerifiedAt: date(d.lastVerifiedAt),
      revokedAt: date(d.revokedAt),
      revokedById: oid(d.revokedBy),
      revokedReason: str(d.revokedReason),
      ...stamps(d),
    }]];
  },
};

export const clinicalTemplateTransform: Transform = {
  collection: 'clinicaltemplates',
  tables: [clinicalTemplates],
  map(d: Doc) {
    const id = docId(d);
    return [[clinicalTemplates, {
      id,
      tenantId: oid(d.tenantId),
      ownerId: oid(d.ownerId),
      kind: str(d.kind),
      name: str(d.name),
      specialty: str(d.specialty),
      shared: bool(d.shared) ?? false,
      shortcut: str(d.shortcut),
      text: str(d.text),
      visit: jsonOrNull(d.visit), // visit.physicalExam is a BSON Map -> plain object
      medications: jsonArray(d.medications),
      usageCount: int(d.usageCount) ?? 0,
      lastUsedAt: date(d.lastUsedAt),
      ...stamps(d),
    }]];
  },
};

export const clinicalTransforms: Transform[] = [
  appointmentTransform,
  visitTransform,
  queueTransform,
  prescriptionTransform,
  labResultTransform,
  imagingTransform,
  procedureTransform,
  referralTransform,
  documentTransform,
  documentRequestTransform,
  documentSealTransform,
  clinicalTemplateTransform,
];
