import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { idPk, idRef } from '../ids';
import { timestamps } from './core';
import { tenants, users } from './tenancy';
import type { PushCategory } from '@/lib/push-categories';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { appointments, visits } from './clinical';
import { doctors } from './tenancy';

/**
 * Patients domain: patients (+ tenants, guardians, conditions, attachments), patient notes and
 * messages, eMCR accounts / invites / access requests / vouchers, share links, mobile devices,
 * waitlist, surveys. Notes: docs/postgres-migration/patients.md.
 */

// ---------------------------------------------------------------------------------------------
// patients (models/Patient.ts)
// tenantIds[] -> join table patient_tenants (position 0 = the record's home clinic).
// address, contacts, identifiers.philHealth/govId, segmentFlags are queried/indexed -> flattened.
// guardians[], preExistingConditions[], attachments[] are filtered / $pull-ed -> child tables.
// allergies (string | object), immunizations, emergencyContact, socialHistory, familyHistory,
// identifiers.other, discountEligibility, revokedSessions are read whole -> jsonb.
// ---------------------------------------------------------------------------------------------

export type PatientAllergy = string | { substance: string; reaction: string; severity: string };

export type PatientImmunization = { name: string; date: string; batch?: string; notes?: string };

export type PatientEmergencyContact = {
  name?: string;
  phone?: string;
  relationship?: string;
  /** Legacy alias of relationship. */
  relation?: string;
};

export type PatientSocialHistory = {
  smoker?: 'never' | 'former' | 'current' | 'unknown';
  alcohol?: 'none' | 'social' | 'regular' | 'unknown';
  drugs?: 'none' | 'occasional' | 'regular' | 'unknown';
  notes?: string;
};

export type PatientDiscountEligibility = {
  pwd?: { eligible: boolean; idNumber?: string; expiryDate?: string };
  senior?: { eligible: boolean; idNumber?: string };
  membership?: {
    eligible: boolean;
    membershipType?: string;
    membershipNumber?: string;
    expiryDate?: string;
    discountPercentage?: number;
  };
};

const PATIENT_SEX = ['male', 'female', 'other'] as const;
const APPOINTMENT_RESTRICTION = ['none', 'deposit_required', 'walk_in_only', 'banned'] as const;

export const patients = pgTable(
  'patients',
  {
    id: idPk(),
    patientCode: text('patient_code'),

    // basic information
    firstName: text('first_name').notNull(),
    middleName: text('middle_name'),
    lastName: text('last_name').notNull(),
    suffix: text('suffix'),
    // Calendar date in practice, but Mongo stored instants (often local midnight in UTC): keep
    // timestamptz so the copy can't shift a day. See notes.
    dateOfBirth: timestamp('date_of_birth', { withTimezone: true }).notNull(),
    sex: text('sex', { enum: PATIENT_SEX }).notNull(),
    civilStatus: text('civil_status'),
    nationality: text('nationality'),
    occupation: text('occupation'),

    // contact
    email: text('email'),
    phone: text('phone').notNull(),
    contactsPhone: text('contacts_phone'),
    contactsEmail: text('contacts_email'),
    contactsAddress: text('contacts_address'),

    // address (required in Mongoose; NOT NULL candidates, see notes)
    addressStreet: text('address_street'),
    addressCity: text('address_city'),
    addressState: text('address_state'),
    addressZipCode: text('address_zip_code'),

    emergencyContact: jsonb('emergency_contact').$type<PatientEmergencyContact>(),

    // identifiers
    identifiersPhilHealth: text('identifiers_phil_health'),
    identifiersGovId: text('identifiers_gov_id'),
    identifiersOther: jsonb('identifiers_other').$type<Record<string, string>>(),

    // medical
    medicalHistory: text('medical_history').default(''),
    allergies: jsonb('allergies').$type<PatientAllergy[]>(),
    immunizations: jsonb('immunizations').$type<PatientImmunization[]>(),
    socialHistory: jsonb('social_history').$type<PatientSocialHistory>(),
    familyHistory: jsonb('family_history').$type<Record<string, string>>(),
    discountEligibility: jsonb('discount_eligibility').$type<PatientDiscountEligibility>(),

    profileImage: text('profile_image'), // select:false; inline data URI until Cloudinary

    // auth (select:false fields: password, otp, revokedSessions, loginQr*, passwordTenantId)
    password: text('password'),
    otp: text('otp'),
    otpExpiry: timestamp('otp_expiry', { withTimezone: true }),
    otpAttempts: integer('otp_attempts').notNull().default(0),
    sessionVersion: integer('session_version').notNull().default(0),
    revokedSessions: jsonb('revoked_sessions').$type<{ jti: string; exp: string }[]>(),
    loginQrTokenHash: text('login_qr_token_hash'),
    loginQrTokenExpiry: timestamp('login_qr_token_expiry', { withTimezone: true }),
    loginQrTenantId: idRef('login_qr_tenant_id').references(() => tenants.id),
    passwordTenantId: idRef('password_tenant_id').references(() => tenants.id),
    // Shared grouping id across one person's linked records (one of their patient ids). Not a FK:
    // the record whose id was used may be deleted while the group lives on.
    accountId: idRef('account_id'),
    selfRegistered: boolean('self_registered'),

    readNotificationIds: text('read_notification_ids').array().notNull().default(sql`'{}'::text[]`),

    active: boolean('active').notNull().default(true),

    // segmentation
    tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
    segmentIsVIP: boolean('segment_is_vip').notNull().default(false),
    segmentIsHighRisk: boolean('segment_is_high_risk').notNull().default(false),
    segmentIsHighUtilizer: boolean('segment_is_high_utilizer').notNull().default(false),
    segmentHasRecurringNoShow: boolean('segment_has_recurring_no_show').notNull().default(false),
    segmentIsPendingVerification: boolean('segment_is_pending_verification').notNull().default(false),
    segmentHasOutstandingBalance: boolean('segment_has_outstanding_balance').notNull().default(false),

    // automation markers
    lastBirthdayGreetingAt: timestamp('last_birthday_greeting_at', { withTimezone: true }),
    emcrInstructionsSentAt: timestamp('emcr_instructions_sent_at', { withTimezone: true }),
    lastHealthReminderAt: timestamp('last_health_reminder_at', { withTimezone: true }),
    reengagementSentAt: timestamp('reengagement_sent_at', { withTimezone: true }),
    appointmentRestriction: text('appointment_restriction', { enum: APPOINTMENT_RESTRICTION }),
    restrictionAppliedAt: timestamp('restriction_applied_at', { withTimezone: true }),
    noShowNotifiedCount: integer('no_show_notified_count'),

    ...timestamps,
  },
  (t) => [
    // Global, not per tenant (patient codes come from one global sequence).
    uniqueIndex('patients_patient_code_uq').on(t.patientCode).where(sql`${t.patientCode} is not null`),
    // Mongo's {tenantIds, x} compounds can't span the join table; tenant scoping goes through
    // patient_tenants, and these cover the second key.
    index('patients_last_name_first_name_idx').on(t.lastName, t.firstName),
    index('patients_email_idx').on(t.email).where(sql`${t.email} is not null`),
    index('patients_date_of_birth_idx').on(t.dateOfBirth),
    index('patients_created_at_idx').on(t.createdAt.desc()),
    index('patients_identifiers_phil_health_idx')
      .on(t.identifiersPhilHealth)
      .where(sql`${t.identifiersPhilHealth} is not null`),
    index('patients_identifiers_gov_id_idx').on(t.identifiersGovId).where(sql`${t.identifiersGovId} is not null`),
    // sign-in lookups (before a clinic is known)
    index('patients_phone_idx').on(t.phone),
    index('patients_contacts_phone_idx').on(t.contactsPhone).where(sql`${t.contactsPhone} is not null`),
    index('patients_account_id_idx').on(t.accountId).where(sql`${t.accountId} is not null`),
    index('patients_login_qr_token_hash_idx')
      .on(t.loginQrTokenHash)
      .where(sql`${t.loginQrTokenHash} is not null`),
    index('patients_tags_idx').using('gin', t.tags),
    // segmentFlags.* (Mongo: {tenantIds, flag}); only true rows are ever filtered for
    index('patients_segment_is_vip_idx').on(t.id).where(sql`${t.segmentIsVIP}`),
    index('patients_segment_is_high_risk_idx').on(t.id).where(sql`${t.segmentIsHighRisk}`),
    index('patients_segment_is_high_utilizer_idx').on(t.id).where(sql`${t.segmentIsHighUtilizer}`),
    index('patients_segment_has_outstanding_balance_idx').on(t.id).where(sql`${t.segmentHasOutstandingBalance}`),
    // search: pg_trgm on first_name, last_name, email, phone, address_city, address_state (regex search in app/api/patients)
    check('patients_sex_chk', sql`${t.sex} in ('male', 'female', 'other')`),
    check(
      'patients_appointment_restriction_chk',
      sql`${t.appointmentRestriction} in ('none', 'deposit_required', 'walk_in_only', 'banned')`
    ),
  ]
);

/** patients.tenantIds[]: the clinics that share this record. position 0 is the home clinic. */
export const patientTenants = pgTable(
  'patient_tenants',
  {
    patientId: idRef('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    // tenantIds[0] is read as the record's home clinic (otp-scope, self-qr, family, claim).
    position: integer('position').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.patientId, t.tenantId] }),
    index('patient_tenants_tenant_idx').on(t.tenantId),
  ]
);

/** patients.guardians[]: who may manage this record from their own login (family accounts). */
export const patientGuardians = pgTable(
  'patient_guardians',
  {
    id: idPk(), // Mongo subdocs had _id: false; new ids are generated on copy
    patientId: idRef('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    guardianPatientId: idRef('guardian_patient_id') // Mongoose field: patient
      .notNull()
      .references(() => patients.id),
    relationship: text('relationship'),
    source: text('source', { enum: ['phone', 'clinic'] }).notNull(),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    addedById: idRef('added_by_id').references(() => users.id), // Mongoose field: addedBy
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('patient_guardians_patient_idx').on(t.patientId),
    index('patient_guardians_guardian_patient_idx').on(t.guardianPatientId),
    check('patient_guardians_source_chk', sql`${t.source} in ('phone', 'clinic')`),
  ]
);

/** patients.preExistingConditions[] (broadcast filters on condition). */
export const patientPreExistingConditions = pgTable(
  'patient_pre_existing_conditions',
  {
    id: idPk(), // Mongo subdoc _id
    patientId: idRef('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    condition: text('condition').notNull(),
    diagnosisDate: timestamp('diagnosis_date', { withTimezone: true }),
    status: text('status', { enum: ['active', 'resolved', 'chronic'] }).notNull().default('active'),
    notes: text('notes'),
  },
  (t) => [
    index('patient_pre_existing_conditions_patient_idx').on(t.patientId, t.position),
    // search: pg_trgm on condition
    check('patient_pre_existing_conditions_status_chk', sql`${t.status} in ('active', 'resolved', 'chronic')`),
  ]
);

/**
 * patients.attachments[] (models/Attachment.ts AttachmentSchema, embedded). id = the subdoc _id,
 * used as fileId in /api/patients/[id]/files/[fileId]. tenant_id = the clinic that uploaded it.
 */
export const patientAttachments = pgTable(
  'patient_attachments',
  {
    id: idPk(),
    patientId: idRef('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    filename: text('filename').notNull(),
    contentType: text('content_type'),
    size: integer('size'), // bytes
    url: text('url'), // storage URL, or an inline data: URI on rows not yet moved to Cloudinary
    gridFsId: idRef('grid_fs_id'), // legacy GridFS pointer; no GridFS bucket is in use
    uploadedById: idRef('uploaded_by_id').references(() => users.id), // Mongoose field: uploadedBy
    tenantId: idRef('tenant_id').references(() => tenants.id), // nullable: older rows predate it
    uploadDate: timestamp('upload_date', { withTimezone: true }).notNull().defaultNow(),
    notes: text('notes'),
  },
  (t) => [
    index('patient_attachments_patient_idx').on(t.patientId, t.position),
    index('patient_attachments_tenant_idx').on(t.tenantId),
  ]
);

// ---------------------------------------------------------------------------------------------
// patient_notes (models/PatientNote.ts)
// author.userId is indexed -> author flattened. attachments[] only stored/read whole -> jsonb.
// ---------------------------------------------------------------------------------------------

export type PatientNoteAttachment = { url?: string; name?: string; type?: string; uploadedAt?: string };

export const patientNotes = pgTable(
  'patient_notes',
  {
    id: idPk(),
    // Optional in Mongoose (NOT NULL candidate): older notes may have none.
    tenantId: idRef('tenant_id').references(() => tenants.id),
    patientId: idRef('patient_id') // Mongoose field: patient
      .notNull()
      .references(() => patients.id),
    authorUserId: idRef('author_user_id').notNull().references(() => users.id),
    authorName: text('author_name').notNull(),
    authorRole: text('author_role').notNull(),
    content: text('content').notNull(),
    visibility: text('visibility', { enum: ['private', 'internal', 'shared'] }).notNull().default('internal'),
    priority: text('priority', { enum: ['low', 'normal', 'high'] }).default('normal'),
    tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
    attachments: jsonb('attachments').$type<PatientNoteAttachment[]>(),
    ...timestamps,
  },
  (t) => [
    index('patient_notes_patient_created_at_idx').on(t.patientId, t.createdAt.desc()),
    index('patient_notes_patient_visibility_idx').on(t.patientId, t.visibility),
    index('patient_notes_author_user_created_at_idx').on(t.authorUserId, t.createdAt.desc()),
    index('patient_notes_tenant_patient_visibility_created_at_idx').on(
      t.tenantId,
      t.patientId,
      t.visibility,
      t.createdAt.desc()
    ),
    check('patient_notes_visibility_chk', sql`${t.visibility} in ('private', 'internal', 'shared')`),
    check('patient_notes_priority_chk', sql`${t.priority} in ('low', 'normal', 'high')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// patient_messages (models/PatientMessage.ts)
// sender is never queried -> jsonb.
// ---------------------------------------------------------------------------------------------

export type PatientMessageSender = {
  kind: 'staff' | 'clinic';
  userId?: string;
  name?: string;
  role?: string;
};

export const patientMessages = pgTable(
  'patient_messages',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').notNull().references(() => tenants.id),
    patientId: idRef('patient_id') // Mongoose field: patient
      .notNull()
      .references(() => patients.id),
    kind: text('kind', { enum: ['message', 'announcement'] }).notNull().default('message'),
    title: text('title').notNull(),
    message: text('message').notNull(),
    sender: jsonb('sender').$type<PatientMessageSender>().notNull(),
    batchId: text('batch_id'),
    ...timestamps,
  },
  (t) => [
    index('patient_messages_patient_tenant_created_at_idx').on(t.patientId, t.tenantId, t.createdAt.desc()),
    index('patient_messages_tenant_created_at_idx').on(t.tenantId, t.createdAt.desc()),
    // TTL: delete where created_at < now() - interval '365 days'
    check('patient_messages_kind_chk', sql`${t.kind} in ('message', 'announcement')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// emcr_accounts (models/EmcrAccount.ts)
// activation.* is queried and indexed -> flattened. dependents[] is filtered on patientId and
// $pull-ed -> child table. activationHistory[] is append-only and read whole -> jsonb.
// ---------------------------------------------------------------------------------------------

export type EmcrActivationHistoryEntry = {
  source: 'code' | 'manual';
  plan: 'basic' | 'plus';
  ref?: string;
  batchId?: string;
  tenantId?: string;
  days: number;
  expiresAt: string;
  at: string;
  by?: string;
};

export const emcrAccounts = pgTable(
  'emcr_accounts',
  {
    id: idPk(),
    phone: text('phone'), // E.164
    selfPatientId: idRef('self_patient_id').references(() => patients.id),
    otp: text('otp'), // select:false
    otpExpiry: timestamp('otp_expiry', { withTimezone: true }),
    otpAttempts: integer('otp_attempts').notNull().default(0),
    password: text('password'), // select:false
    passwordSetAt: timestamp('password_set_at', { withTimezone: true }),
    passwordSetBy: text('password_set_by', { enum: ['user', 'staff'] }),
    mustChangePassword: boolean('must_change_password'),
    passwordTenantId: idRef('password_tenant_id').references(() => tenants.id),
    loginId: text('login_id'),
    termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
    // activation (all null when the account was never activated)
    activationPlan: text('activation_plan', { enum: ['basic', 'plus'] }),
    activationActivatedAt: timestamp('activation_activated_at', { withTimezone: true }),
    activationExpiresAt: timestamp('activation_expires_at', { withTimezone: true }),
    activationRemindersSent: text('activation_reminders_sent').array(),
    activationHistory: jsonb('activation_history')
      .$type<EmcrActivationHistoryEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    disabled: boolean('disabled'),
    sessionVersion: integer('session_version').notNull().default(0),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('emcr_accounts_phone_uq').on(t.phone).where(sql`${t.phone} is not null`),
    uniqueIndex('emcr_accounts_self_patient_uq').on(t.selfPatientId).where(sql`${t.selfPatientId} is not null`),
    uniqueIndex('emcr_accounts_login_id_uq').on(t.loginId).where(sql`${t.loginId} is not null`),
    index('emcr_accounts_activation_expires_at_idx').on(t.activationExpiresAt),
    check('emcr_accounts_password_set_by_chk', sql`${t.passwordSetBy} in ('user', 'staff')`),
    check('emcr_accounts_activation_plan_chk', sql`${t.activationPlan} in ('basic', 'plus')`),
  ]
);

/** emcr_accounts.dependents[]: records the holder manages without a self record link. */
export const emcrAccountDependents = pgTable(
  'emcr_account_dependents',
  {
    id: idPk(), // Mongo subdocs had _id: false; new ids are generated on copy
    accountId: idRef('account_id')
      .notNull()
      .references(() => emcrAccounts.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    patientId: idRef('patient_id')
      .notNull()
      .references(() => patients.id),
    relationship: text('relationship'),
    source: text('source', { enum: ['phone_dob', 'clinic'] }).notNull(),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('emcr_account_dependents_account_idx').on(t.accountId, t.position),
    index('emcr_account_dependents_patient_idx').on(t.patientId),
    check('emcr_account_dependents_source_chk', sql`${t.source} in ('phone_dob', 'clinic')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// emcr_invites (models/EmcrInvite.ts). dependentIds[] -> join table emcr_invite_dependents.
// ---------------------------------------------------------------------------------------------

export const emcrInvites = pgTable(
  'emcr_invites',
  {
    id: idPk(),
    codeHash: text('code_hash').notNull(),
    tenantId: idRef('tenant_id').notNull().references(() => tenants.id),
    mode: text('mode', { enum: ['self', 'guardian'] }).notNull(),
    patientId: idRef('patient_id')
      .notNull()
      .references(() => patients.id),
    relationship: text('relationship'),
    phone: text('phone').notNull(),
    channel: text('channel', { enum: ['print', 'sms', 'both'] }).notNull(),
    issuedById: idRef('issued_by_id').references(() => users.id), // Mongoose field: issuedBy
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    usedByAccountId: idRef('used_by_account_id').references(() => emcrAccounts.id), // Mongoose field: usedByAccount
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('emcr_invites_code_hash_uq').on(t.codeHash),
    index('emcr_invites_tenant_patient_used_revoked_idx').on(t.tenantId, t.patientId, t.usedAt, t.revokedAt),
    check('emcr_invites_mode_chk', sql`${t.mode} in ('self', 'guardian')`),
    check('emcr_invites_channel_chk', sql`${t.channel} in ('print', 'sms', 'both')`),
  ]
);

/** emcr_invites.dependentIds[] (guardian invites: more records at the clinic). */
export const emcrInviteDependents = pgTable(
  'emcr_invite_dependents',
  {
    inviteId: idRef('invite_id')
      .notNull()
      .references(() => emcrInvites.id, { onDelete: 'cascade' }),
    patientId: idRef('patient_id')
      .notNull()
      .references(() => patients.id),
  },
  (t) => [
    primaryKey({ columns: [t.inviteId, t.patientId] }),
    index('emcr_invite_dependents_patient_idx').on(t.patientId),
  ]
);

// ---------------------------------------------------------------------------------------------
// emcr_access_requests (models/EmcrAccessRequest.ts)
// ---------------------------------------------------------------------------------------------

export const emcrAccessRequests = pgTable(
  'emcr_access_requests',
  {
    id: idPk(),
    kind: text('kind', { enum: ['access', 'adult_profile'] }).notNull(),
    tenantId: idRef('tenant_id').notNull().references(() => tenants.id),
    patientId: idRef('patient_id').references(() => patients.id),
    accountId: idRef('account_id').references(() => emcrAccounts.id),
    relationship: text('relationship'),
    firstName: text('first_name').notNull(),
    lastName: text('last_name'),
    dateOfBirth: timestamp('date_of_birth', { withTimezone: true }),
    contactPhone: text('contact_phone'),
    contactEmail: text('contact_email'),
    status: text('status', { enum: ['pending', 'approved', 'rejected'] }).notNull().default('pending'),
    decidedById: idRef('decided_by_id').references(() => users.id), // Mongoose field: decidedBy
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    note: text('note'),
    termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('emcr_access_requests_tenant_status_created_at_idx').on(t.tenantId, t.status, t.createdAt.desc()),
    index('emcr_access_requests_account_status_idx').on(t.accountId, t.status),
    index('emcr_access_requests_patient_idx').on(t.patientId),
    check('emcr_access_requests_kind_chk', sql`${t.kind} in ('access', 'adult_profile')`),
    check('emcr_access_requests_status_chk', sql`${t.status} in ('pending', 'approved', 'rejected')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// health_summary_share_links (models/HealthSummaryShareLink.ts)
// ---------------------------------------------------------------------------------------------

export const healthSummaryShareLinks = pgTable(
  'health_summary_share_links',
  {
    id: idPk(),
    tokenHash: text('token_hash').notNull(),
    patientId: idRef('patient_id') // Mongoose field: patient
      .notNull()
      .references(() => patients.id),
    // Mongoose field: tid. Clinic scope of the session that made it; null = every clinic.
    tid: idRef('tenant_id').references(() => tenants.id),
    sharedById: idRef('shared_by_id').references(() => patients.id), // Mongoose field: sharedBy
    accountId: idRef('account_id').references(() => emcrAccounts.id), // Mongoose field: account
    label: text('label'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    accessCount: integer('access_count').notNull().default(0),
    lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('health_summary_share_links_token_hash_uq').on(t.tokenHash),
    index('health_summary_share_links_patient_expires_at_idx').on(t.patientId, t.expiresAt.desc()),
    index('health_summary_share_links_shared_by_idx').on(t.sharedById).where(sql`${t.sharedById} is not null`),
    index('health_summary_share_links_account_idx').on(t.accountId).where(sql`${t.accountId} is not null`),
  ]
);

// ---------------------------------------------------------------------------------------------
// mobile_devices (models/MobileDevice.ts). pushPrefs is read whole -> jsonb.
// ---------------------------------------------------------------------------------------------

export const mobileDevices = pgTable(
  'mobile_devices',
  {
    id: idPk(),
    patientId: idRef('patient_id').references(() => patients.id),
    userId: idRef('user_id').references(() => users.id),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    deviceId: text('device_id').notNull(),
    pushToken: text('push_token'),
    platform: text('platform', { enum: ['ios', 'android'] }).notNull(),
    appVersion: text('app_version'),
    pushPrefs: jsonb('push_prefs').$type<Partial<Record<PushCategory, boolean>>>(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    // Mongo indexed null patientId as a value (user-owned rows): keep NULLS NOT DISTINCT.
    unique('mobile_devices_patient_device_uq').on(t.patientId, t.deviceId).nullsNotDistinct(),
    uniqueIndex('mobile_devices_user_device_uq').on(t.userId, t.deviceId).where(sql`${t.userId} is not null`),
    index('mobile_devices_push_token_idx').on(t.pushToken).where(sql`${t.pushToken} is not null`),
    index('mobile_devices_device_id_idx').on(t.deviceId),
    index('mobile_devices_tenant_idx').on(t.tenantId),
    check('mobile_devices_platform_chk', sql`${t.platform} in ('ios', 'android')`),
    // The pre-validate hook: a device belongs to exactly one patient or one user.
    check('mobile_devices_single_owner_chk', sql`num_nonnulls(${t.patientId}, ${t.userId}) = 1`),
  ]
);

// ---------------------------------------------------------------------------------------------
// voucher_batches (models/VoucherBatch.ts), activation_codes (models/ActivationCode.ts)
// ---------------------------------------------------------------------------------------------

export const voucherBatches = pgTable(
  'voucher_batches',
  {
    id: idPk(),
    batchNumber: text('batch_number').notNull(),
    tenantId: idRef('tenant_id').notNull().references(() => tenants.id),
    clinicName: text('clinic_name').notNull(),
    plan: text('plan', { enum: ['basic', 'plus'] }).notNull().default('basic'),
    quantity: integer('quantity').notNull(),
    days: integer('days').notNull(),
    faceValue: numeric('face_value', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    wholesalePrice: numeric('wholesale_price', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    status: text('status', { enum: ['unpaid', 'paid', 'void'] }).notNull().default('unpaid'),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    receivedBy: text('received_by'), // platform admin email
    paymentRef: text('payment_ref'),
    amountReceived: numeric('amount_received', { precision: 12, scale: 2, mode: 'number' }),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidReason: text('void_reason'),
    notes: text('notes'),
    createdBy: text('created_by').notNull(), // platform admin email
    ...timestamps,
  },
  (t) => [
    uniqueIndex('voucher_batches_batch_number_uq').on(t.batchNumber),
    index('voucher_batches_tenant_idx').on(t.tenantId),
    index('voucher_batches_status_idx').on(t.status),
    check('voucher_batches_plan_chk', sql`${t.plan} in ('basic', 'plus')`),
    check('voucher_batches_status_chk', sql`${t.status} in ('unpaid', 'paid', 'void')`),
  ]
);

export const activationCodes = pgTable(
  'activation_codes',
  {
    id: idPk(),
    codeHash: text('code_hash').notNull(),
    codeEncrypted: text('code_encrypted').notNull(), // select:false
    last4: text('last4').notNull(),
    // A clinic voucher has a batch and a clinic; one bought online (/voucher) has neither and
    // points at its purchase instead (activation_codes_owner_chk).
    batchId: idRef('batch_id').references(() => voucherBatches.id),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    purchaseId: idRef('purchase_id').references((): AnyPgColumn => voucherPurchases.id),
    status: text('status', { enum: ['unsold', 'redeemed', 'void'] }).notNull().default('unsold'),
    redeemedById: idRef('redeemed_by_id').references(() => emcrAccounts.id), // Mongoose field: redeemedBy
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('activation_codes_code_hash_uq').on(t.codeHash),
    index('activation_codes_tenant_idx').on(t.tenantId),
    index('activation_codes_batch_status_idx').on(t.batchId, t.status),
    // Online codes, for the platform's online-voucher page.
    index('activation_codes_purchase_idx').on(t.purchaseId).where(sql`${t.purchaseId} is not null`),
    check('activation_codes_status_chk', sql`${t.status} in ('unsold', 'redeemed', 'void')`),
    check(
      'activation_codes_owner_chk',
      sql`(${t.batchId} is not null and ${t.tenantId} is not null) or ${t.purchaseId} is not null`
    ),
  ]
);

// voucher_purchases (models/VoucherPurchase.ts): one eMCR voucher bought online on /voucher,
// paid through the platform's PayMongo account. The code is drawn when the purchase starts and
// becomes redeemable (its activation_codes row is written) when the payment lands. `token` is
// the secret in the buyer's return link. Unpaid rows older than 30 days are deleted by the
// notification-cleanup cron (Mongo had a partial TTL index); paid rows are the sales record.
export const voucherPurchases = pgTable(
  'voucher_purchases',
  {
    id: idPk(),
    token: text('token').notNull(),
    email: text('email').notNull(), // trimmed, lowercased
    amount: numeric('amount', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    days: integer('days').notNull(),
    status: text('status', { enum: ['pending', 'paid'] }).notNull().default('pending'),
    codeEncrypted: text('code_encrypted').notNull(), // select:false
    checkoutSessionId: text('checkout_session_id'),
    paymentId: text('payment_id'),
    paidAmount: numeric('paid_amount', { precision: 12, scale: 2, mode: 'number' }),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    activationCodeId: idRef('activation_code_id').references((): AnyPgColumn => activationCodes.id),
    emailedAt: timestamp('emailed_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('voucher_purchases_token_uq').on(t.token),
    index('voucher_purchases_status_created_idx').on(t.status, t.createdAt.desc()),
    index('voucher_purchases_email_created_idx').on(t.email, t.createdAt.desc()),
    index('voucher_purchases_status_paid_idx').on(t.status, t.paidAt),
    check('voucher_purchases_status_chk', sql`${t.status} in ('pending', 'paid')`),
    check('voucher_purchases_amount_chk', sql`${t.amount} >= 0`),
    check('voucher_purchases_days_chk', sql`${t.days} >= 1`),
  ]
);

// ---------------------------------------------------------------------------------------------
// waitlist_entries (models/WaitlistEntry.ts)
// ---------------------------------------------------------------------------------------------

export const waitlistEntries = pgTable(
  'waitlist_entries',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').notNull().references(() => tenants.id),
    patientId: idRef('patient_id') // Mongoose field: patient
      .notNull()
      .references(() => patients.id),
    doctorId: idRef('doctor_id').references((): AnyPgColumn => doctors.id), // Mongoose field: doctor
    preferredDate: timestamp('preferred_date', { withTimezone: true }),
    preferredTime: text('preferred_time'),
    priority: integer('priority').notNull().default(0),
    status: text('status', { enum: ['waiting', 'filled', 'removed'] }).notNull().default('waiting'),
    filledAppointmentId: idRef('filled_appointment_id').references((): AnyPgColumn => appointments.id),
    filledAt: timestamp('filled_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('waitlist_entries_status_idx').on(t.status),
    index('waitlist_entries_tenant_status_priority_created_at_idx').on(
      t.tenantId,
      t.status,
      t.priority.desc(),
      t.createdAt
    ),
    uniqueIndex('waitlist_entries_waiting_patient_uq')
      .on(t.tenantId, t.patientId)
      .where(sql`${t.status} = 'waiting'`),
    index('waitlist_entries_patient_idx').on(t.patientId),
    check('waitlist_entries_status_chk', sql`${t.status} in ('waiting', 'filled', 'removed')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// surveys (models/Survey.ts, ISurveyResponse: one patient-satisfaction response per visit)
// ---------------------------------------------------------------------------------------------

export const surveys = pgTable(
  'surveys',
  {
    id: idPk(),
    // Optional in Mongoose (NOT NULL candidate): public survey links may have stored none.
    tenantId: idRef('tenant_id').references(() => tenants.id),
    visitId: idRef('visit_id').notNull().references((): AnyPgColumn => visits.id),
    patientId: idRef('patient_id').references(() => patients.id),
    overallRating: integer('overall_rating').notNull(),
    doctorRating: integer('doctor_rating'),
    staffRating: integer('staff_rating'),
    facilityRating: integer('facility_rating'),
    waitTimeRating: integer('wait_time_rating'),
    comments: text('comments'),
    wouldRecommend: boolean('would_recommend'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text('ip_address'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('surveys_visit_uq').on(t.visitId),
    index('surveys_patient_idx').on(t.patientId),
    index('surveys_tenant_submitted_at_idx').on(t.tenantId, t.submittedAt.desc()),
  ]
);
