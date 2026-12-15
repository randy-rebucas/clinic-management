import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  json,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { idPk, idRef } from '../ids';
import { timestamps } from './core';
import { tenants, users } from './tenancy';
import type { IVital, IPhysicalExam, ISOAPNotes } from '@/lib/domain/Visit';
import type { ClinicalAbstract } from '@/lib/domain/DocumentRequest';
import type { TemplateMedication, TemplateVisitContent } from '@/lib/clinical-templates';
import { invoices } from './billing';
import { medicines } from './inventory';
import { patients } from './patients';
import { doctors, rooms } from './tenancy';

/**
 * Clinical domain: appointments, visits, queue, prescriptions, lab results, imaging, procedures,
 * referrals, documents, document requests, document seals, clinical templates.
 * Notes: docs/postgres-migration/clinical.md.
 *
 * tenant_id is nullable on every legacy clinical model (Mongoose declared it optional); see the
 * notes for NOT NULL candidates. DocumentRequest and ClinicalTemplate required it from day one.
 */

// ---------------------------------------------------------------------------------------------
// Shared jsonb shapes
// ---------------------------------------------------------------------------------------------

/** One embedded Attachment (models/Attachment.ts) when stored as jsonb. `_id` keeps the subdoc id. */
export type AttachmentJson = {
  _id?: string;
  filename: string;
  contentType?: string;
  size?: number;
  url?: string;
  gridFsId?: string;
  uploadedBy?: string;
  tenantId?: string;
  uploadDate?: string;
  notes?: string;
};

/**
 * Columns of an embedded Attachment as a child-table row. id = the subdocument _id, which the
 * /files/[fileId] routes look up. A function so every table gets fresh column builders.
 */
const attachmentColumns = () => ({
  id: idPk(),
  position: integer('position').notNull(),
  filename: text('filename').notNull(),
  contentType: text('content_type'),
  size: integer('size'), // bytes
  url: text('url'), // may be a base64 data: URL on legacy rows
  gridFsId: idRef('grid_fs_id'),
  uploadedById: idRef('uploaded_by_id').references(() => users.id),
  tenantId: idRef('tenant_id').references(() => tenants.id),
  uploadDate: timestamp('upload_date', { withTimezone: true }).notNull().defaultNow(),
  notes: text('notes'),
});

// ---------------------------------------------------------------------------------------------
// appointments (models/Appointment.ts)
// teleconsult.roomName is set by dotted update -> flattened. All refs are columns.
// ---------------------------------------------------------------------------------------------

const APPOINTMENT_STATUSES = ['pending', 'scheduled', 'confirmed', 'rescheduled', 'no-show', 'completed', 'cancelled'] as const;

export const appointments = pgTable(
  'appointments',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose: NOT NULL candidate
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id), // Mongoose field: patient
    doctorId: idRef('doctor_id').references((): AnyPgColumn => doctors.id), // Mongoose field: doctor
    providerId: idRef('provider_id').references(() => users.id), // Mongoose field: provider
    appointmentCode: text('appointment_code'),
    appointmentDate: timestamp('appointment_date', { withTimezone: true }),
    appointmentTime: text('appointment_time'), // HH:mm
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
    duration: integer('duration').default(30), // minutes, 15-240 (app-side)
    status: text('status', { enum: APPOINTMENT_STATUSES }).notNull().default('scheduled'),
    isWalkIn: boolean('is_walk_in').notNull().default(false),
    queueNumber: integer('queue_number'),
    estimatedWaitTime: integer('estimated_wait_time'), // minutes
    queueId: idRef('queue_id').references((): AnyPgColumn => queues.id),
    room: text('room'),
    modality: text('modality', { enum: ['in-person', 'teleconsult'] }).notNull().default('in-person'),
    teleconsultRoomName: text('teleconsult_room_name'), // teleconsult.roomName
    reason: text('reason'),
    notes: text('notes').default(''),
    createdById: idRef('created_by_id').references(() => users.id), // Mongoose field: createdBy
    archived: boolean('archived'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true }),
    reminderClaimedAt: timestamp('reminder_claimed_at', { withTimezone: true }),
    insuranceCheckedAt: timestamp('insurance_checked_at', { withTimezone: true }),
    recurringParentId: idRef('recurring_parent_id').references((): AnyPgColumn => appointments.id),
    recurringOccurrenceDate: date('recurring_occurrence_date', { mode: 'string' }), // clinic-local yyyy-MM-dd
    waitlistProcessedAt: timestamp('waitlist_processed_at', { withTimezone: true }),
    waitlistFilledById: idRef('waitlist_filled_by_id').references((): AnyPgColumn => appointments.id), // Mongoose field: waitlistFilledBy
    ...timestamps,
  },
  (t) => [
    index('appointments_patient_idx').on(t.patientId),
    index('appointments_scheduled_at_idx').on(t.scheduledAt),
    index('appointments_queue_number_idx').on(t.queueNumber),
    index('appointments_room_idx').on(t.room),
    index('appointments_tenant_recurring_parent_idx')
      .on(t.tenantId, t.recurringParentId)
      .where(sql`${t.recurringParentId} is not null`),
    uniqueIndex('appointments_tenant_appointment_code_uq')
      .on(t.tenantId, t.appointmentCode)
      .where(sql`${t.appointmentCode} is not null`),
    // uniq_active_doctor_slot: no double booking of a doctor's slot; walk-ins excluded.
    uniqueIndex('appointments_active_doctor_slot_uq')
      .on(t.tenantId, t.doctorId, t.appointmentDate, t.appointmentTime)
      .where(
        sql`${t.status} in ('pending', 'scheduled', 'confirmed', 'rescheduled') and ${t.doctorId} is not null and ${t.appointmentDate} is not null and ${t.appointmentTime} is not null and ${t.isWalkIn} = false`
      ),
    // NULLS FIRST: the staff list sorts undated appointments first (as Mongo did); a backward scan
    // also serves `desc nulls last`.
    index('appointments_tenant_date_time_idx').on(t.tenantId, t.appointmentDate.asc().nullsFirst(), t.appointmentTime.asc().nullsFirst()),
    index('appointments_tenant_doctor_date_idx').on(t.tenantId, t.doctorId, t.appointmentDate),
    index('appointments_tenant_provider_scheduled_idx').on(t.tenantId, t.providerId, t.scheduledAt),
    index('appointments_tenant_patient_date_idx').on(t.tenantId, t.patientId, t.appointmentDate.desc()),
    index('appointments_tenant_patient_status_idx').on(t.tenantId, t.patientId, t.status),
    index('appointments_tenant_status_scheduled_idx').on(t.tenantId, t.status, t.scheduledAt),
    index('appointments_tenant_room_date_time_idx').on(t.tenantId, t.room, t.appointmentDate, t.appointmentTime),
    index('appointments_tenant_walk_in_date_idx').on(t.tenantId, t.isWalkIn, t.appointmentDate),
    index('appointments_tenant_date_status_idx').on(t.tenantId, t.appointmentDate, t.status),
    index('appointments_tenant_patient_created_idx').on(t.tenantId, t.patientId, t.createdAt.desc()),
    index('appointments_tenant_created_by_idx').on(t.tenantId, t.createdById),
    index('appointments_date_status_idx').on(t.appointmentDate, t.status), // cross-tenant crons
    index('appointments_tenant_archived_created_idx').on(t.tenantId, t.archived, t.createdAt),
    index('appointments_queue_idx').on(t.queueId), // FK join
    index('appointments_waitlist_filled_by_idx').on(t.waitlistFilledById), // FK join
    check('appointments_status_chk', sql`${t.status} in ('pending', 'scheduled', 'confirmed', 'rescheduled', 'no-show', 'completed', 'cancelled')`),
    check('appointments_modality_chk', sql`${t.modality} in ('in-person', 'teleconsult')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// visits (models/Visit.ts)
// diagnoses[] (filtered on code, $unwind-ed) -> visit_diagnoses.
// treatmentPlan.medications[] ($unwind + name match in medication autocomplete) -> visit_treatment_medications.
// treatmentPlan.followUp (cron-scanned + indexed) -> flattened treatment_plan_follow_up_*.
// treatmentPlan.procedures / .lifestyle, vitals, physicalExam, soapNotes, digitalSignature -> jsonb.
// prescriptions / labsOrdered / imagingOrdered / proceduresPerformed [ObjectId] -> join tables.
// attachments[] ($push, $elemMatch by _id, totalled for storage) -> visit_attachments.
// ---------------------------------------------------------------------------------------------

export type VisitTreatmentProcedure = { name: string; description?: string; scheduledDate?: string };
export type VisitLifestyle = { category?: string; instructions?: string };
export type VisitDigitalSignature = {
  providerName?: string;
  providerId?: string;
  signatureData?: string; // base64 image
  signedAt?: string;
  ipAddress?: string;
};

export const visits = pgTable(
  'visits',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose: NOT NULL candidate
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id),
    visitCode: text('visit_code'), // required in Mongoose: NOT NULL candidate
    date: timestamp('date', { withTimezone: true }).notNull().defaultNow(),
    providerId: idRef('provider_id').references(() => users.id),
    contentAuthorId: idRef('content_author_id').references(() => users.id),
    visitType: text('visit_type', {
      enum: ['consultation', 'follow-up', 'checkup', 'emergency', 'teleconsult', 'vaccination'],
    })
      .notNull()
      .default('consultation'),
    chiefComplaint: text('chief_complaint'),
    historyOfPresentIllness: text('history_of_present_illness'),
    admittingImpression: text('admitting_impression'),
    vitals: jsonb('vitals').$type<IVital>(),
    physicalExam: jsonb('physical_exam').$type<IPhysicalExam>(),
    assessment: text('assessment'), // legacy
    plan: text('plan'), // legacy
    soapNotes: jsonb('soap_notes').$type<ISOAPNotes>(),
    // treatmentPlan
    treatmentPlanProcedures: jsonb('treatment_plan_procedures').$type<VisitTreatmentProcedure[]>(),
    treatmentPlanLifestyle: jsonb('treatment_plan_lifestyle').$type<VisitLifestyle[]>(),
    treatmentPlanFollowUpDate: timestamp('treatment_plan_follow_up_date', { withTimezone: true }),
    treatmentPlanFollowUpInstructions: text('treatment_plan_follow_up_instructions'),
    treatmentPlanFollowUpReminderSent: boolean('treatment_plan_follow_up_reminder_sent').default(false),
    digitalSignature: jsonb('digital_signature').$type<VisitDigitalSignature>(),
    notes: text('notes'),
    followUpDate: timestamp('follow_up_date', { withTimezone: true }),
    followUpReminderSent: boolean('follow_up_reminder_sent').notNull().default(false),
    followUpReminderClaimedAt: timestamp('follow_up_reminder_claimed_at', { withTimezone: true }),
    followUpAppointmentId: idRef('follow_up_appointment_id').references((): AnyPgColumn => appointments.id),
    feedbackRequested: boolean('feedback_requested').notNull().default(false),
    feedbackToken: text('feedback_token'),
    status: text('status', { enum: ['draft', 'open', 'closed', 'cancelled'] }).notNull().default('open'),
    archived: boolean('archived'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('visits_patient_idx').on(t.patientId),
    index('visits_date_idx').on(t.date),
    index('visits_feedback_token_idx').on(t.feedbackToken).where(sql`${t.feedbackToken} is not null`),
    index('visits_tenant_patient_date_idx').on(t.tenantId, t.patientId, t.date.desc()),
    index('visits_tenant_provider_date_idx').on(t.tenantId, t.providerId, t.date.desc()),
    index('visits_tenant_status_date_idx').on(t.tenantId, t.status, t.date.desc()),
    uniqueIndex('visits_tenant_visit_code_uq').on(t.tenantId, t.visitCode).where(sql`${t.visitCode} is not null`),
    index('visits_treatment_plan_follow_up_date_idx')
      .on(t.treatmentPlanFollowUpDate)
      .where(sql`${t.treatmentPlanFollowUpDate} is not null`),
    index('visits_follow_up_date_idx').on(t.followUpDate).where(sql`${t.followUpDate} is not null`),
    index('visits_tenant_archived_created_idx').on(t.tenantId, t.archived, t.createdAt),
    index('visits_tenant_visit_type_date_idx').on(t.tenantId, t.visitType, t.date.desc()),
    index('visits_tenant_date_status_idx').on(t.tenantId, t.date, t.status),
    index('visits_tenant_patient_status_idx').on(t.tenantId, t.patientId, t.status),
    index('visits_follow_up_appointment_idx').on(t.followUpAppointmentId), // FK join
    check('visits_visit_type_chk', sql`${t.visitType} in ('consultation', 'follow-up', 'checkup', 'emergency', 'teleconsult', 'vaccination')`),
    check('visits_status_chk', sql`${t.status} in ('draft', 'open', 'closed', 'cancelled')`),
  ]
);

/** visits.diagnoses[] */
export const visitDiagnoses = pgTable(
  'visit_diagnoses',
  {
    id: idPk(),
    visitId: idRef('visit_id')
      .notNull()
      .references(() => visits.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    code: text('code'), // ICD-10
    description: text('description'),
    primary: boolean('primary').notNull().default(false),
  },
  (t) => [
    uniqueIndex('visit_diagnoses_visit_position_uq').on(t.visitId, t.position),
    index('visit_diagnoses_code_idx').on(t.code), // replaces Mongo queries on 'diagnoses.code' (multikey scan)
  ]
);

/** visits.treatmentPlan.medications[] */
export const visitTreatmentMedications = pgTable(
  'visit_treatment_medications',
  {
    id: idPk(),
    visitId: idRef('visit_id')
      .notNull()
      .references(() => visits.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    name: text('name').notNull(),
    dosage: text('dosage'),
    frequency: text('frequency'),
    duration: text('duration'),
    quantity: doublePrecision('quantity'),
    instructions: text('instructions'),
  },
  (t) => [uniqueIndex('visit_treatment_medications_visit_position_uq').on(t.visitId, t.position)]
);

/** visits.attachments[] */
export const visitAttachments = pgTable(
  'visit_attachments',
  {
    ...attachmentColumns(),
    visitId: idRef('visit_id')
      .notNull()
      .references(() => visits.id, { onDelete: 'cascade' }),
  },
  (t) => [index('visit_attachments_visit_idx').on(t.visitId, t.position)]
);

/** visits.prescriptions[] */
export const visitPrescriptions = pgTable(
  'visit_prescriptions',
  {
    visitId: idRef('visit_id')
      .notNull()
      .references(() => visits.id, { onDelete: 'cascade' }),
    prescriptionId: idRef('prescription_id')
      .notNull()
      .references((): AnyPgColumn => prescriptions.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.visitId, t.prescriptionId] }),
    index('visit_prescriptions_prescription_idx').on(t.prescriptionId),
  ]
);

/** visits.labsOrdered[] */
export const visitLabResults = pgTable(
  'visit_lab_results',
  {
    visitId: idRef('visit_id')
      .notNull()
      .references(() => visits.id, { onDelete: 'cascade' }),
    labResultId: idRef('lab_result_id')
      .notNull()
      .references((): AnyPgColumn => labResults.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.visitId, t.labResultId] }),
    index('visit_lab_results_lab_result_idx').on(t.labResultId),
  ]
);

/** visits.imagingOrdered[] */
export const visitImaging = pgTable(
  'visit_imaging',
  {
    visitId: idRef('visit_id')
      .notNull()
      .references(() => visits.id, { onDelete: 'cascade' }),
    imagingId: idRef('imaging_id')
      .notNull()
      .references((): AnyPgColumn => imaging.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.visitId, t.imagingId] }),
    index('visit_imaging_imaging_idx').on(t.imagingId),
  ]
);

/** visits.proceduresPerformed[] */
export const visitProcedures = pgTable(
  'visit_procedures',
  {
    visitId: idRef('visit_id')
      .notNull()
      .references(() => visits.id, { onDelete: 'cascade' }),
    procedureId: idRef('procedure_id')
      .notNull()
      .references((): AnyPgColumn => procedures.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.visitId, t.procedureId] }),
    index('visit_procedures_procedure_idx').on(t.procedureId),
  ]
);

// ---------------------------------------------------------------------------------------------
// queues (models/Queue.ts)
// vitals is Mixed -> jsonb (same shape as Visit vitals).
// ---------------------------------------------------------------------------------------------

export const queues = pgTable(
  'queues',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose: NOT NULL candidate
    queueNumber: text('queue_number'), // generated (lib/queue-number.ts); "A001", "W005"
    queueType: text('queue_type', { enum: ['appointment', 'walk-in', 'follow-up'] }).notNull(),
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id),
    patientName: text('patient_name'), // required in Mongoose: NOT NULL candidate
    appointmentId: idRef('appointment_id').references((): AnyPgColumn => appointments.id),
    visitId: idRef('visit_id').references((): AnyPgColumn => visits.id),
    doctorId: idRef('doctor_id').references((): AnyPgColumn => doctors.id),
    roomId: idRef('room_id').references((): AnyPgColumn => rooms.id),
    status: text('status', { enum: ['waiting', 'in-progress', 'away', 'completed', 'cancelled', 'no-show'] })
      .notNull()
      .default('waiting'),
    awayReason: text('away_reason', { enum: ['lab', 'missed'] }),
    priority: integer('priority').notNull().default(0), // 0 normal, 1 high, 2 urgent
    estimatedWaitTime: integer('estimated_wait_time'),
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
    calledAt: timestamp('called_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    checkedIn: boolean('checked_in').notNull().default(false),
    checkedInAt: timestamp('checked_in_at', { withTimezone: true }),
    checkInMethod: text('check_in_method', { enum: ['manual', 'qr_code', 'kiosk', 'app'] }),
    qrCode: text('qr_code'),
    positionNotified: integer('position_notified'),
    consultationDuration: integer('consultation_duration'), // minutes, computed on save
    completionNotes: text('completion_notes'),
    nextAction: text('next_action', { enum: ['billing', 'pharmacy', 'lab', 'checkout'] }),
    vitals: jsonb('vitals').$type<IVital>(),
    notes: text('notes'),
    ...timestamps,
  },
  (t) => [
    index('queues_queue_type_idx').on(t.queueType),
    index('queues_patient_idx').on(t.patientId),
    index('queues_appointment_idx').on(t.appointmentId),
    index('queues_visit_idx').on(t.visitId),
    index('queues_doctor_idx').on(t.doctorId),
    index('queues_room_idx').on(t.roomId),
    index('queues_priority_idx').on(t.priority),
    index('queues_queued_at_idx').on(t.queuedAt),
    index('queues_checked_in_idx').on(t.checkedIn),
    index('queues_tenant_status_priority_queued_idx').on(t.tenantId, t.status, t.priority, t.queuedAt),
    index('queues_tenant_doctor_status_priority_idx').on(t.tenantId, t.doctorId, t.status, t.priority),
    index('queues_tenant_room_status_idx').on(t.tenantId, t.roomId, t.status),
    index('queues_tenant_checked_in_status_idx').on(t.tenantId, t.checkedIn, t.status),
    index('queues_tenant_qr_code_idx').on(t.tenantId, t.qrCode),
    uniqueIndex('queues_tenant_queue_number_uq').on(t.tenantId, t.queueNumber).where(sql`${t.queueNumber} is not null`),
    // One patient in consult per doctor.
    uniqueIndex('queues_tenant_doctor_in_consult_uq')
      .on(t.tenantId, t.doctorId)
      .where(sql`${t.status} = 'in-progress' and ${t.doctorId} is not null`),
    check('queues_queue_type_chk', sql`${t.queueType} in ('appointment', 'walk-in', 'follow-up')`),
    check('queues_status_chk', sql`${t.status} in ('waiting', 'in-progress', 'away', 'completed', 'cancelled', 'no-show')`),
    check('queues_away_reason_chk', sql`${t.awayReason} in ('lab', 'missed')`),
    check('queues_check_in_method_chk', sql`${t.checkInMethod} in ('manual', 'qr_code', 'kiosk', 'app')`),
    check('queues_next_action_chk', sql`${t.nextAction} in ('billing', 'pharmacy', 'lab', 'checkout')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// prescriptions (models/Prescription.ts)
// medications[] (counted/unwound by reports, matched on name/medicineId, indexed by dispensing)
//   -> prescription_medications (position = the medicationIndex dispenses refer to).
// pharmacyDispenses[] ($push guarded by 'pharmacyDispenses.N' $exists) -> prescription_dispenses;
//   unique (prescription_id, position) keeps that optimistic-concurrency guard.
// digitalSignature, copies, drugInteractions are read/replaced whole -> jsonb.
// ---------------------------------------------------------------------------------------------

export type PrescriptionCalculatedDosage = {
  dose?: string;
  frequency?: string;
  totalDailyDose?: string;
  instructions?: string;
};
export type PrescriptionDigitalSignature = { providerName?: string; signatureData?: string; signedAt?: string };
export type PrescriptionCopies = {
  patientCopy?: { printedAt?: string; printedBy?: string; digitalCopySent?: boolean; sentAt?: string };
  clinicCopy?: { archivedAt?: string; archivedBy?: string; location?: string };
};
export type PrescriptionDrugInteraction = {
  medication1: string;
  medication2: string;
  severity: 'mild' | 'moderate' | 'severe' | 'contraindicated';
  description: string;
  recommendation?: string;
  checkedAt?: string;
};
export type PrescriptionDispenseItem = { medicationIndex: number; quantity: number };

const PRESCRIPTION_STATUSES = ['active', 'completed', 'cancelled', 'dispensed', 'partially-dispensed'] as const;

export const prescriptions = pgTable(
  'prescriptions',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose: NOT NULL candidate
    prescriptionCode: text('prescription_code'), // required in Mongoose: NOT NULL candidate
    visitId: idRef('visit_id').references((): AnyPgColumn => visits.id),
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id),
    prescribedById: idRef('prescribed_by_id').references(() => users.id),
    contentAuthorId: idRef('content_author_id').references(() => users.id),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    notes: text('notes'),
    status: text('status', { enum: PRESCRIPTION_STATUSES }).notNull().default('active'),
    pharmacyDispenseId: text('pharmacy_dispense_id'), // legacy
    digitalSignature: jsonb('digital_signature').$type<PrescriptionDigitalSignature>(),
    printable: boolean('printable').notNull().default(true),
    copies: jsonb('copies').$type<PrescriptionCopies>(),
    drugInteractions: jsonb('drug_interactions').$type<PrescriptionDrugInteraction[]>(),
    archived: boolean('archived'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    expiryWarningsSent: integer('expiry_warnings_sent').array(),
    refillRemindersSent: integer('refill_reminders_sent').array(),
    lastMedicationReminderSlot: text('last_medication_reminder_slot'), // clinic-local "yyyy-MM-dd HH"
    ...timestamps,
  },
  (t) => [
    index('prescriptions_tenant_patient_issued_idx').on(t.tenantId, t.patientId, t.issuedAt.desc()),
    index('prescriptions_tenant_visit_idx').on(t.tenantId, t.visitId),
    index('prescriptions_tenant_prescribed_by_issued_idx').on(t.tenantId, t.prescribedById, t.issuedAt.desc()),
    index('prescriptions_tenant_status_issued_idx').on(t.tenantId, t.status, t.issuedAt.desc()),
    index('prescriptions_tenant_patient_status_idx').on(t.tenantId, t.patientId, t.status),
    uniqueIndex('prescriptions_tenant_prescription_code_uq')
      .on(t.tenantId, t.prescriptionCode)
      .where(sql`${t.prescriptionCode} is not null`),
    index('prescriptions_status_issued_idx').on(t.status, t.issuedAt.desc()), // cross-tenant crons
    index('prescriptions_tenant_archived_created_idx').on(t.tenantId, t.archived, t.createdAt),
    check('prescriptions_status_chk', sql`${t.status} in ('active', 'completed', 'cancelled', 'dispensed', 'partially-dispensed')`),
  ]
);

/** prescriptions.medications[] */
export const prescriptionMedications = pgTable(
  'prescription_medications',
  {
    id: idPk(),
    prescriptionId: idRef('prescription_id')
      .notNull()
      .references(() => prescriptions.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(), // = medicationIndex in dispense items
    medicineId: idRef('medicine_id').references((): AnyPgColumn => medicines.id),
    name: text('name').notNull(),
    genericName: text('generic_name'),
    form: text('form'),
    strength: text('strength'),
    dose: text('dose'),
    route: text('route'),
    frequency: text('frequency'),
    durationDays: integer('duration_days'),
    quantity: doublePrecision('quantity'),
    instructions: text('instructions'),
    calculatedDosage: jsonb('calculated_dosage').$type<PrescriptionCalculatedDosage>(),
  },
  (t) => [
    uniqueIndex('prescription_medications_prescription_position_uq').on(t.prescriptionId, t.position),
    index('prescription_medications_medicine_idx').on(t.medicineId), // FK join (medicines page)
  ]
);

/** prescriptions.pharmacyDispenses[] */
export const prescriptionDispenses = pgTable(
  'prescription_dispenses',
  {
    id: idPk(),
    prescriptionId: idRef('prescription_id')
      .notNull()
      .references(() => prescriptions.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    pharmacyId: text('pharmacy_id'), // free text, not a ref
    pharmacyName: text('pharmacy_name'),
    dispensedAt: timestamp('dispensed_at', { withTimezone: true }),
    dispensedBy: text('dispensed_by'), // display name, not a ref
    quantityDispensed: doublePrecision('quantity_dispensed'),
    items: jsonb('items').$type<PrescriptionDispenseItem[]>(), // null on legacy rows
    notes: text('notes'),
    trackingNumber: text('tracking_number'),
  },
  (t) => [uniqueIndex('prescription_dispenses_prescription_position_uq').on(t.prescriptionId, t.position)]
);

// ---------------------------------------------------------------------------------------------
// lab_results (models/LabResult.ts)
// request.* (filtered/sorted on testType, urgency) -> flattened request_*.
// thirdPartyLab.* (webhook filters on externalRequestId, status, labCode) -> flattened third_party_*.
// results / referenceRanges (Mixed) and abnormalFlags (Map) -> jsonb.
// attachments[] (push, $elemMatch by _id, storage totals) -> lab_result_attachments.
// ---------------------------------------------------------------------------------------------

const LAB_STATUSES = ['ordered', 'in-progress', 'completed', 'reviewed', 'cancelled'] as const;

export const labResults = pgTable(
  'lab_results',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose: NOT NULL candidate
    visitId: idRef('visit_id').references((): AnyPgColumn => visits.id),
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id),
    orderedById: idRef('ordered_by_id').references(() => users.id),
    orderDate: timestamp('order_date', { withTimezone: true }).notNull().defaultNow(),
    requestCode: text('request_code'),
    orderCode: text('order_code'), // shared by the tests of one order
    // request (required subdocument)
    requestTestType: text('request_test_type'), // request.testType, required: NOT NULL candidate
    requestTestCode: text('request_test_code'),
    requestDescription: text('request_description'),
    requestUrgency: text('request_urgency', { enum: ['routine', 'urgent', 'stat'] }).default('routine'),
    requestSpecialInstructions: text('request_special_instructions'),
    requestFastingRequired: boolean('request_fasting_required').default(false),
    requestPreparationNotes: text('request_preparation_notes'),
    // thirdPartyLab (all null when the test is done in-house)
    thirdPartyLabName: text('third_party_lab_name'), // labName (required inside the subdocument)
    thirdPartyLabId: text('third_party_lab_id'), // labId: external identifier, not a ref
    thirdPartyLabCode: text('third_party_lab_code'),
    thirdPartyIntegrationType: text('third_party_integration_type', { enum: ['manual', 'api', 'hl7', 'other'] }),
    thirdPartyApiEndpoint: text('third_party_api_endpoint'),
    thirdPartyApiKey: text('third_party_api_key'), // never returned (routes select -thirdPartyLab.apiKey)
    thirdPartyExternalRequestId: text('third_party_external_request_id'),
    thirdPartyExternalResultId: text('third_party_external_result_id'),
    thirdPartyStatus: text('third_party_status', { enum: ['pending', 'sent', 'received', 'error'] }),
    thirdPartySentAt: timestamp('third_party_sent_at', { withTimezone: true }),
    thirdPartyReceivedAt: timestamp('third_party_received_at', { withTimezone: true }),
    thirdPartyErrorMessage: text('third_party_error_message'),
    // results
    // json, not jsonb: jsonb reorders the keys, and the lab's order is how the values are shown.
    results: json('results').$type<Record<string, unknown>>(),
    resultDate: timestamp('result_date', { withTimezone: true }),
    interpretation: text('interpretation'),
    referenceRanges: jsonb('reference_ranges').$type<Record<string, unknown>>(),
    abnormalFlags: jsonb('abnormal_flags').$type<Record<string, 'high' | 'low' | 'normal'>>(),
    status: text('status', { enum: LAB_STATUSES }).notNull().default('ordered'),
    receivedById: idRef('received_by_id').references(() => users.id),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    performedById: idRef('performed_by_id').references(() => users.id),
    reviewedById: idRef('reviewed_by_id').references(() => users.id),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    awaitingReview: boolean('awaiting_review'),
    resultsInNoticeAt: timestamp('results_in_notice_at', { withTimezone: true }),
    notificationSent: boolean('notification_sent').notNull().default(false),
    notificationClaimedAt: timestamp('notification_claimed_at', { withTimezone: true }),
    notificationSentAt: timestamp('notification_sent_at', { withTimezone: true }),
    notificationMethod: text('notification_method', { enum: ['email', 'sms', 'both'] }),
    notificationAttempts: integer('notification_attempts'),
    notificationFailedAt: timestamp('notification_failed_at', { withTimezone: true }),
    archived: boolean('archived'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('lab_results_patient_idx').on(t.patientId),
    index('lab_results_tenant_patient_order_date_idx').on(t.tenantId, t.patientId, t.orderDate.desc()),
    index('lab_results_tenant_visit_idx').on(t.tenantId, t.visitId),
    index('lab_results_tenant_reviewed_by_idx').on(t.tenantId, t.reviewedById),
    index('lab_results_tenant_ordered_by_order_date_idx').on(t.tenantId, t.orderedById, t.orderDate.desc()),
    index('lab_results_tenant_status_order_date_idx').on(t.tenantId, t.status, t.orderDate.desc()),
    index('lab_results_tenant_patient_status_idx').on(t.tenantId, t.patientId, t.status),
    uniqueIndex('lab_results_tenant_request_code_uq').on(t.tenantId, t.requestCode).where(sql`${t.requestCode} is not null`),
    index('lab_results_tenant_archived_created_idx').on(t.tenantId, t.archived, t.createdAt),
    index('lab_results_tenant_order_code_idx').on(t.tenantId, t.orderCode).where(sql`${t.orderCode} is not null`),
    check('lab_results_status_chk', sql`${t.status} in ('ordered', 'in-progress', 'completed', 'reviewed', 'cancelled')`),
    check('lab_results_request_urgency_chk', sql`${t.requestUrgency} in ('routine', 'urgent', 'stat')`),
    check('lab_results_third_party_integration_type_chk', sql`${t.thirdPartyIntegrationType} in ('manual', 'api', 'hl7', 'other')`),
    check('lab_results_third_party_status_chk', sql`${t.thirdPartyStatus} in ('pending', 'sent', 'received', 'error')`),
    check('lab_results_notification_method_chk', sql`${t.notificationMethod} in ('email', 'sms', 'both')`),
  ]
);

/** lab_results.attachments[] */
export const labResultAttachments = pgTable(
  'lab_result_attachments',
  {
    ...attachmentColumns(),
    labResultId: idRef('lab_result_id')
      .notNull()
      .references(() => labResults.id, { onDelete: 'cascade' }),
  },
  (t) => [index('lab_result_attachments_lab_result_idx').on(t.labResultId, t.position)]
);

// ---------------------------------------------------------------------------------------------
// imaging (models/Imaging.ts). Table name kept singular: "imaging" is uncountable.
// images[] is only ever set whole (erasure sets []) -> jsonb.
// ---------------------------------------------------------------------------------------------

export const imaging = pgTable(
  'imaging',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose: NOT NULL candidate
    visitId: idRef('visit_id').references((): AnyPgColumn => visits.id),
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id),
    orderedById: idRef('ordered_by_id').references(() => users.id),
    modality: text('modality'),
    bodyPart: text('body_part'),
    orderDate: timestamp('order_date', { withTimezone: true }).notNull().defaultNow(),
    findings: text('findings'),
    impression: text('impression'),
    images: jsonb('images').$type<AttachmentJson[]>(),
    status: text('status', { enum: ['ordered', 'completed', 'reported', 'cancelled'] }).notNull().default('ordered'),
    reportedById: idRef('reported_by_id').references(() => users.id),
    reportedAt: timestamp('reported_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('imaging_tenant_patient_order_date_idx').on(t.tenantId, t.patientId, t.orderDate.desc()),
    index('imaging_tenant_visit_idx').on(t.tenantId, t.visitId),
    index('imaging_tenant_reported_by_idx').on(t.tenantId, t.reportedById),
    index('imaging_tenant_ordered_by_order_date_idx').on(t.tenantId, t.orderedById, t.orderDate.desc()),
    index('imaging_tenant_status_order_date_idx').on(t.tenantId, t.status, t.orderDate.desc()),
    index('imaging_tenant_patient_status_idx').on(t.tenantId, t.patientId, t.status),
    index('imaging_tenant_modality_idx').on(t.tenantId, t.modality),
    check('imaging_status_chk', sql`${t.status} in ('ordered', 'completed', 'reported', 'cancelled')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// procedures (models/Procedure.ts). attachments[] never queried -> jsonb.
// ---------------------------------------------------------------------------------------------

export const procedures = pgTable(
  'procedures',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose: NOT NULL candidate
    visitId: idRef('visit_id').references((): AnyPgColumn => visits.id),
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id),
    type: text('type'),
    performedById: idRef('performed_by_id').references(() => users.id),
    date: timestamp('date', { withTimezone: true }).notNull().defaultNow(),
    details: text('details'),
    outcome: text('outcome'),
    attachments: jsonb('attachments').$type<AttachmentJson[]>(),
    ...timestamps,
  },
  (t) => [
    index('procedures_tenant_patient_date_idx').on(t.tenantId, t.patientId, t.date.desc()),
    index('procedures_tenant_visit_idx').on(t.tenantId, t.visitId),
    index('procedures_tenant_performed_by_date_idx').on(t.tenantId, t.performedById, t.date.desc()),
    index('procedures_tenant_type_date_idx').on(t.tenantId, t.type, t.date.desc()),
  ]
);

// ---------------------------------------------------------------------------------------------
// referrals (models/Referral.ts)
// referringContact.name is searched -> flattened referring_contact_*.
// feedback.submittedBy is indexed -> flattened feedback_*.
// medications [String] -> text[]. attachments[] never queried -> jsonb.
// ---------------------------------------------------------------------------------------------

export type ReferralAttachment = { filename: string; url: string; uploadDate?: string };

export const referrals = pgTable(
  'referrals',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose: NOT NULL candidate
    referralCode: text('referral_code'), // generated; NOT NULL candidate
    type: text('type', { enum: ['doctor_to_doctor', 'patient_to_patient', 'external'] }).notNull(),
    referringDoctorId: idRef('referring_doctor_id').references((): AnyPgColumn => doctors.id),
    referringPatientId: idRef('referring_patient_id').references((): AnyPgColumn => patients.id),
    referringClinic: text('referring_clinic'),
    referringContactName: text('referring_contact_name'),
    referringContactPhone: text('referring_contact_phone'),
    referringContactEmail: text('referring_contact_email'),
    receivingDoctorId: idRef('receiving_doctor_id').references((): AnyPgColumn => doctors.id),
    receivingClinic: text('receiving_clinic'),
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id),
    reason: text('reason').notNull(),
    urgency: text('urgency', { enum: ['routine', 'urgent', 'stat'] }).notNull().default('routine'),
    specialty: text('specialty'),
    notes: text('notes'),
    chiefComplaint: text('chief_complaint'),
    diagnosis: text('diagnosis'),
    relevantHistory: text('relevant_history'),
    medications: text('medications').array(),
    attachments: jsonb('attachments').$type<ReferralAttachment[]>(),
    status: text('status', { enum: ['pending', 'accepted', 'completed', 'declined', 'cancelled'] })
      .notNull()
      .default('pending'),
    referredDate: timestamp('referred_date', { withTimezone: true }).notNull().defaultNow(),
    acceptedDate: timestamp('accepted_date', { withTimezone: true }),
    completedDate: timestamp('completed_date', { withTimezone: true }),
    declinedDate: timestamp('declined_date', { withTimezone: true }),
    declinedReason: text('declined_reason'),
    visitId: idRef('visit_id').references((): AnyPgColumn => visits.id),
    appointmentId: idRef('appointment_id').references((): AnyPgColumn => appointments.id),
    followUpRequired: boolean('follow_up_required').notNull().default(false),
    followUpDate: timestamp('follow_up_date', { withTimezone: true }),
    followUpNotes: text('follow_up_notes'),
    followUpReminderSentAt: timestamp('follow_up_reminder_sent_at', { withTimezone: true }),
    escalationSentAt: timestamp('escalation_sent_at', { withTimezone: true }),
    feedbackRating: integer('feedback_rating'), // 1-5 (app-side)
    feedbackComments: text('feedback_comments'),
    feedbackSubmittedById: idRef('feedback_submitted_by_id').references(() => users.id),
    feedbackSubmittedAt: timestamp('feedback_submitted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('referrals_referral_code_idx').on(t.referralCode),
    index('referrals_type_idx').on(t.type),
    index('referrals_referring_doctor_idx').on(t.referringDoctorId),
    index('referrals_referring_patient_idx').on(t.referringPatientId),
    index('referrals_receiving_doctor_idx').on(t.receivingDoctorId),
    index('referrals_patient_idx').on(t.patientId),
    index('referrals_urgency_idx').on(t.urgency),
    index('referrals_status_idx').on(t.status),
    index('referrals_visit_idx').on(t.visitId),
    index('referrals_appointment_idx').on(t.appointmentId),
    index('referrals_tenant_referring_doctor_status_idx').on(t.tenantId, t.referringDoctorId, t.status),
    index('referrals_tenant_receiving_doctor_status_idx').on(t.tenantId, t.receivingDoctorId, t.status),
    index('referrals_tenant_patient_status_idx').on(t.tenantId, t.patientId, t.status),
    index('referrals_tenant_status_referred_date_idx').on(t.tenantId, t.status, t.referredDate.desc()),
    index('referrals_tenant_type_status_idx').on(t.tenantId, t.type, t.status),
    index('referrals_tenant_feedback_submitted_by_idx').on(t.tenantId, t.feedbackSubmittedById),
    uniqueIndex('referrals_tenant_referral_code_uq').on(t.tenantId, t.referralCode).where(sql`${t.referralCode} is not null`),
    check('referrals_type_chk', sql`${t.type} in ('doctor_to_doctor', 'patient_to_patient', 'external')`),
    check('referrals_urgency_chk', sql`${t.urgency} in ('routine', 'urgent', 'stat')`),
    check('referrals_status_chk', sql`${t.status} in ('pending', 'accepted', 'completed', 'declined', 'cancelled')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// documents (models/Document.ts)
// medicalCertificate.validUntil is filtered (expiry horizon) -> flattened medical_certificate_*.
// referral, imaging, labResultMetadata are read whole -> jsonb.
// metadata is Mixed -> jsonb (lib/document-file.ts filters on metadata.cloudinaryPublicId / fileRemovedAt).
// tags [String] -> text[] with a GIN index.
// ---------------------------------------------------------------------------------------------

export type DocumentReferralInfo = { referringDoctor?: string; referringClinic?: string; referralDate?: string; reason?: string };
export type DocumentImagingInfo = { modality?: string; bodyPart?: string; studyDate?: string; radiologist?: string };
export type DocumentLabResultMetadata = { testType?: string; testDate?: string; labName?: string };

const DOCUMENT_CATEGORIES = [
  'referral',
  'laboratory_result',
  'imaging',
  'medical_certificate',
  'prescription',
  'invoice',
  'id',
  'insurance',
  'other',
] as const;

export const documents = pgTable(
  'documents',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose: NOT NULL candidate
    documentCode: text('document_code'), // required + generated: NOT NULL candidate
    title: text('title').notNull(),
    description: text('description'),
    category: text('category', { enum: DOCUMENT_CATEGORIES }).notNull(),
    documentType: text('document_type', { enum: ['pdf', 'image', 'word', 'excel', 'other'] }).notNull(),
    filename: text('filename').notNull(),
    originalFilename: text('original_filename').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(), // bytes
    url: text('url').notNull(), // base64 data URL or external URL
    thumbnailUrl: text('thumbnail_url'),
    patientId: idRef('patient_id').references((): AnyPgColumn => patients.id),
    visitId: idRef('visit_id').references((): AnyPgColumn => visits.id),
    appointmentId: idRef('appointment_id').references((): AnyPgColumn => appointments.id),
    labResultId: idRef('lab_result_id').references((): AnyPgColumn => labResults.id),
    invoiceId: idRef('invoice_id').references((): AnyPgColumn => invoices.id),
    tags: text('tags').array(),
    scanned: boolean('scanned').notNull().default(false),
    ocrText: text('ocr_text'),
    expiryDate: timestamp('expiry_date', { withTimezone: true }),
    expiryAlertsSent: integer('expiry_alerts_sent').array(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    referral: jsonb('referral').$type<DocumentReferralInfo>(),
    imaging: jsonb('imaging').$type<DocumentImagingInfo>(),
    medicalCertificateIssueDate: timestamp('medical_certificate_issue_date', { withTimezone: true }),
    medicalCertificateValidUntil: timestamp('medical_certificate_valid_until', { withTimezone: true }),
    medicalCertificatePurpose: text('medical_certificate_purpose'),
    medicalCertificateRestrictions: text('medical_certificate_restrictions'),
    labResultMetadata: jsonb('lab_result_metadata').$type<DocumentLabResultMetadata>(),
    uploadedById: idRef('uploaded_by_id').references(() => users.id), // required: NOT NULL candidate
    uploadDate: timestamp('upload_date', { withTimezone: true }).notNull().defaultNow(),
    lastModifiedById: idRef('last_modified_by_id').references(() => users.id),
    lastModifiedDate: timestamp('last_modified_date', { withTimezone: true }),
    status: text('status', { enum: ['active', 'archived', 'deleted'] }).notNull().default('active'),
    isConfidential: boolean('is_confidential').notNull().default(false),
    notes: text('notes'),
    ...timestamps,
  },
  (t) => [
    index('documents_document_code_idx').on(t.documentCode),
    index('documents_title_idx').on(t.title),
    index('documents_category_idx').on(t.category),
    index('documents_document_type_idx').on(t.documentType),
    index('documents_patient_idx').on(t.patientId),
    index('documents_visit_idx').on(t.visitId),
    index('documents_appointment_idx').on(t.appointmentId),
    index('documents_lab_result_idx').on(t.labResultId),
    index('documents_invoice_idx').on(t.invoiceId),
    index('documents_tenant_patient_category_status_idx').on(t.tenantId, t.patientId, t.category, t.status),
    index('documents_tenant_category_status_idx').on(t.tenantId, t.category, t.status),
    // Mongo {tenantId, tags} multikey index -> GIN on the array (tenant filtered after).
    index('documents_tags_idx').using('gin', t.tags),
    // search: pg_trgm on title, description, ocr_text (Mongo text index, tenant-prefixed)
    index('documents_tenant_upload_date_idx').on(t.tenantId, t.uploadDate.desc()),
    index('documents_tenant_expiry_date_idx').on(t.tenantId, t.expiryDate),
    index('documents_tenant_uploaded_by_upload_date_idx').on(t.tenantId, t.uploadedById, t.uploadDate.desc()),
    index('documents_tenant_last_modified_by_idx').on(t.tenantId, t.lastModifiedById),
    index('documents_tenant_visit_category_idx').on(t.tenantId, t.visitId, t.category),
    index('documents_tenant_appointment_category_idx').on(t.tenantId, t.appointmentId, t.category),
    uniqueIndex('documents_tenant_document_code_uq').on(t.tenantId, t.documentCode).where(sql`${t.documentCode} is not null`),
    check(
      'documents_category_chk',
      sql`${t.category} in ('referral', 'laboratory_result', 'imaging', 'medical_certificate', 'prescription', 'invoice', 'id', 'insurance', 'other')`
    ),
    check('documents_document_type_chk', sql`${t.documentType} in ('pdf', 'image', 'word', 'excel', 'other')`),
    check('documents_status_chk', sql`${t.status} in ('active', 'archived', 'deleted')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// document_requests (models/DocumentRequest.ts). abstract is read/written whole -> jsonb.
// ---------------------------------------------------------------------------------------------

const DOCUMENT_REQUEST_PURPOSES = [
  'personal',
  'second_opinion',
  'sick_leave',
  'school',
  'fit_to_work',
  'insurance',
  'employment',
  'travel',
  'legal',
  'other',
] as const;

export const documentRequests = pgTable(
  'document_requests',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id),
    kind: text('kind', { enum: ['medical_records', 'medical_certificate', 'clinical_abstract'] }).notNull(),
    requestCode: text('request_code').notNull(),
    purpose: text('purpose', { enum: DOCUMENT_REQUEST_PURPOSES }).notNull(),
    purposeNote: text('purpose_note'),
    visitId: idRef('visit_id').references((): AnyPgColumn => visits.id),
    periodFrom: date('period_from', { mode: 'string' }), // clinic-local yyyy-MM-dd
    periodTo: date('period_to', { mode: 'string' }),
    abstract: jsonb('abstract').$type<ClinicalAbstract>(),
    abstractAuthorId: idRef('abstract_author_id').references(() => users.id),
    abstractSavedAt: timestamp('abstract_saved_at', { withTimezone: true }),
    status: text('status', { enum: ['pending', 'released', 'declined', 'cancelled', 'revoked'] })
      .notNull()
      .default('pending'),
    decidedById: idRef('decided_by_id').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    cutoff: timestamp('cutoff', { withTimezone: true }),
    availableUntil: timestamp('available_until', { withTimezone: true }),
    downloadCount: integer('download_count').notNull().default(0),
    lastDownloadedAt: timestamp('last_downloaded_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('document_requests_tenant_status_created_idx').on(t.tenantId, t.status, t.createdAt.desc()),
    index('document_requests_patient_created_idx').on(t.patientId, t.createdAt.desc()),
    uniqueIndex('document_requests_pending_uq')
      .on(t.tenantId, t.patientId, t.kind)
      .where(sql`${t.status} = 'pending'`),
    index('document_requests_visit_idx').on(t.visitId), // FK join
    check('document_requests_kind_chk', sql`${t.kind} in ('medical_records', 'medical_certificate', 'clinical_abstract')`),
    check(
      'document_requests_purpose_chk',
      sql`${t.purpose} in ('personal', 'second_opinion', 'sick_leave', 'school', 'fit_to_work', 'insurance', 'employment', 'travel', 'legal', 'other')`
    ),
    check('document_requests_status_chk', sql`${t.status} in ('pending', 'released', 'declined', 'cancelled', 'revoked')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// document_seals (models/DocumentSeal.ts)
// document_id is polymorphic (prescription, visit, lab result, document request, invoice...)
// keyed by document_type -> no FK.
// ---------------------------------------------------------------------------------------------

const SEAL_DOCUMENT_TYPES = [
  'prescription',
  'medical_certificate',
  'lab_request',
  'lab_request_form',
  'referral_letter',
  'medical_records',
  'clinical_abstract',
  'receipt',
] as const;

export const documentSeals = pgTable(
  'document_seals',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in Mongoose
    serial: text('serial').notNull(), // 16-char Crockford base32
    documentType: text('document_type', { enum: SEAL_DOCUMENT_TYPES }).notNull(),
    documentId: idRef('document_id').notNull(), // polymorphic, no FK
    documentCode: text('document_code'),
    copyType: text('copy_type', { enum: ['original', 'patient', 'clinic'] }).notNull().default('original'),
    printNumber: integer('print_number').notNull().default(1),
    contentHash: text('content_hash').notNull(),
    signature: text('signature').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    issuedById: idRef('issued_by_id').references(() => users.id),
    issuedByName: text('issued_by_name'),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    verificationCount: integer('verification_count').notNull().default(0),
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedById: idRef('revoked_by_id').references(() => users.id),
    revokedReason: text('revoked_reason'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('document_seals_serial_uq').on(t.serial),
    index('document_seals_tenant_type_document_issued_idx').on(t.tenantId, t.documentType, t.documentId, t.issuedAt.desc()),
    check(
      'document_seals_document_type_chk',
      sql`${t.documentType} in ('prescription', 'medical_certificate', 'lab_request', 'lab_request_form', 'referral_letter', 'medical_records', 'clinical_abstract', 'receipt')`
    ),
    check('document_seals_copy_type_chk', sql`${t.copyType} in ('original', 'patient', 'clinic')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// clinical_templates (models/ClinicalTemplate.ts)
// visit (incl. the physicalExam Map) and medications[] are read/written whole -> jsonb.
// ---------------------------------------------------------------------------------------------

export const clinicalTemplates = pgTable(
  'clinical_templates',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    ownerId: idRef('owner_id')
      .notNull()
      .references(() => users.id),
    kind: text('kind', { enum: ['visit', 'prescription', 'phrase'] }).notNull(),
    name: text('name').notNull(), // max 80 (app-side)
    specialty: text('specialty'),
    shared: boolean('shared').notNull().default(false),
    shortcut: text('shortcut'), // lowercase, max 20 (app-side)
    text: text('text'), // max 4000 (app-side)
    visit: jsonb('visit').$type<TemplateVisitContent>(),
    medications: jsonb('medications').$type<TemplateMedication[]>(),
    usageCount: integer('usage_count').notNull().default(0),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('clinical_templates_tenant_owner_kind_idx').on(t.tenantId, t.ownerId, t.kind),
    index('clinical_templates_tenant_shared_kind_idx').on(t.tenantId, t.shared, t.kind),
    // A shortcut is unique among one user's phrases.
    uniqueIndex('clinical_templates_tenant_owner_shortcut_uq')
      .on(t.tenantId, t.ownerId, t.shortcut)
      .where(sql`${t.kind} = 'phrase' and ${t.shortcut} is not null`),
    check('clinical_templates_kind_chk', sql`${t.kind} in ('visit', 'prescription', 'phrase')`),
  ]
);
