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
import type { ITenantSettings } from '@/lib/domain/Tenant';
import type { IBusinessHours, ISettings } from '@/lib/domain/Settings';
import type { ApiScope } from '@/lib/domain/ApiKey';
import type { RepVisitSettings } from '@/lib/rep-visit-rules';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { clinicSponsorships } from './billing';
import { patients } from './patients';
import { medicalRepresentatives, repReferralCodes } from './reps';

/**
 * Tenancy domain: tenants, users, roles, permissions, memberships, staff profiles, settings.
 * tenants / tenant_payments / users are the reference examples for docs/postgres-migration/CONVENTIONS.md.
 */

// ---------------------------------------------------------------------------------------------
// tenants (models/Tenant.ts)
// address, settings and billingProfile are read whole -> jsonb.
// subscription and referral fields are queried and indexed -> flattened columns.
// subscription.paymentHistory is filtered and $push-ed -> child table tenant_payments.
// ---------------------------------------------------------------------------------------------

export type TenantAddress = {
  street?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  country?: string;
};

export type TenantBillingProfile = {
  registeredName?: string;
  tin?: string;
  address?: string;
  email?: string;
};

export const tenants = pgTable(
  'tenants',
  {
    id: idPk(),
    name: text('name').notNull(),
    subdomain: text('subdomain').notNull(),
    displayName: text('display_name'),
    locationCode: text('location_code'),
    email: text('email'),
    phone: text('phone'),
    address: jsonb('address').$type<TenantAddress>(),
    settings: jsonb('settings').$type<Partial<ITenantSettings>>(),
    billingProfile: jsonb('billing_profile').$type<TenantBillingProfile>(),
    status: text('status', { enum: ['active', 'inactive', 'suspended'] }).notNull().default('active'),

    // referral
    referralCodeId: idRef('referral_code_id').references((): AnyPgColumn => repReferralCodes.id),
    referralCode: text('referral_code'),
    referralRepId: idRef('referral_rep_id').references((): AnyPgColumn => medicalRepresentatives.id),
    referralAt: timestamp('referral_at', { withTimezone: true }),

    // subscription
    subscriptionPlan: text('subscription_plan'),
    subscriptionStatus: text('subscription_status', { enum: ['active', 'cancelled', 'expired'] }).default('active'),
    subscriptionBillingCycle: text('subscription_billing_cycle', { enum: ['monthly', 'yearly'] }).default('monthly'),
    subscriptionExpiresAt: timestamp('subscription_expires_at', { withTimezone: true }),
    subscriptionRenewalAt: timestamp('subscription_renewal_at', { withTimezone: true }),
    subscriptionLastOrderId: text('subscription_last_order_id'),
    subscriptionPaypalOrderId: text('subscription_paypal_order_id'),
    subscriptionTrialWarningsSent: integer('subscription_trial_warnings_sent').array(),
    subscriptionUsageAlertLevels: jsonb('subscription_usage_alert_levels').$type<Record<string, number>>(),
    // subscription.sponsor (null when the period was not paid by a rep)
    sponsorSponsorshipId: idRef('sponsor_sponsorship_id').references((): AnyPgColumn => clinicSponsorships.id),
    sponsorRepId: idRef('sponsor_rep_id').references((): AnyPgColumn => medicalRepresentatives.id),
    sponsorRepName: text('sponsor_rep_name'),
    sponsorCompany: text('sponsor_company'),

    ...timestamps,
  },
  (t) => [
    uniqueIndex('tenants_subdomain_uq').on(t.subdomain),
    uniqueIndex('tenants_location_code_uq').on(t.locationCode).where(sql`${t.locationCode} is not null`),
    index('tenants_status_idx').on(t.status),
    index('tenants_subscription_status_idx').on(t.subscriptionStatus),
    index('tenants_subscription_last_order_id_idx').on(t.subscriptionLastOrderId),
    index('tenants_subscription_paypal_order_id_idx').on(t.subscriptionPaypalOrderId),
    index('tenants_created_at_idx').on(t.createdAt.desc()),
    index('tenants_referral_rep_id_idx')
      .on(t.referralRepId, t.createdAt.desc())
      .where(sql`${t.referralRepId} is not null`),
    check('tenants_status_chk', sql`${t.status} in ('active', 'inactive', 'suspended')`),
    check('tenants_subscription_status_chk', sql`${t.subscriptionStatus} in ('active', 'cancelled', 'expired')`),
    check('tenants_subscription_billing_cycle_chk', sql`${t.subscriptionBillingCycle} in ('monthly', 'yearly')`),
    check('tenants_subdomain_format_chk', sql`${t.subdomain} ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'`),
    check('tenants_location_code_format_chk', sql`${t.locationCode} ~ '^[a-z0-9]{2,6}$'`),
  ]
);

/** subscription.paymentHistory[] on tenants. */
export const tenantPayments = pgTable(
  'tenant_payments',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    transactionId: text('transaction_id').notNull(),
    orderId: text('order_id').notNull(),
    amount: numeric('amount', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    currency: text('currency').notNull().default('PHP'),
    payerEmail: text('payer_email'),
    plan: text('plan').notNull(),
    billingCycle: text('billing_cycle', { enum: ['monthly', 'yearly'] }).notNull().default('monthly'),
    months: integer('months'),
    sponsorshipId: idRef('sponsorship_id').references((): AnyPgColumn => clinicSponsorships.id),
    status: text('status', { enum: ['completed', 'refunded', 'failed'] }).notNull().default('completed'),
    paidAt: timestamp('paid_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('tenant_payments_tenant_idx').on(t.tenantId, t.position),
    index('tenant_payments_order_id_idx').on(t.orderId),
    index('tenant_payments_transaction_id_idx').on(t.transactionId),
    check('tenant_payments_status_chk', sql`${t.status} in ('completed', 'refunded', 'failed')`),
    check('tenant_payments_billing_cycle_chk', sql`${t.billingCycle} in ('monthly', 'yearly')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// users (models/User.ts)
// permissions[] -> join table user_permissions. revokedSessions is read whole -> jsonb.
// tenant_id is nullable: platform-level users have none (Mongo stored null).
// ---------------------------------------------------------------------------------------------

export const users = pgTable(
  'users',
  {
    id: idPk(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    password: text('password').notNull(), // select:false in Mongoose: never return from data layer by default
    tenantId: idRef('tenant_id').references(() => tenants.id),
    roleId: idRef('role_id').notNull().references((): AnyPgColumn => roles.id), // Mongoose field: role
    staffInfoId: idRef('staff_info_id').references((): AnyPgColumn => staff.id), // legacy
    adminProfileId: idRef('admin_profile_id').references((): AnyPgColumn => admins.id),
    doctorProfileId: idRef('doctor_profile_id').references((): AnyPgColumn => doctors.id),
    nurseProfileId: idRef('nurse_profile_id').references((): AnyPgColumn => nurses.id),
    receptionistProfileId: idRef('receptionist_profile_id').references((): AnyPgColumn => receptionists.id),
    accountantProfileId: idRef('accountant_profile_id').references((): AnyPgColumn => accountants.id),
    medicalRepresentativeProfileId: idRef('medical_representative_profile_id').references((): AnyPgColumn => medicalRepresentatives.id),
    medicalTechnologistProfileId: idRef('medical_technologist_profile_id').references((): AnyPgColumn => medicalTechnologists.id),
    status: text('status', { enum: ['active', 'inactive', 'suspended'] }).notNull().default('active'),
    lastLogin: timestamp('last_login', { withTimezone: true }),
    totpSecret: text('totp_secret'),
    totpEnabled: boolean('totp_enabled').notNull().default(false),
    totpPendingSecret: text('totp_pending_secret'),
    totpLastUsedStep: integer('totp_last_used_step'),
    sessionVersion: integer('session_version').notNull().default(0),
    revokedSessions: jsonb('revoked_sessions').$type<{ jti: string; exp: string }[]>(),
    mustSetPassword: boolean('must_set_password').notNull().default(false),
    inviteTokenHash: text('invite_token_hash'),
    inviteExpiresAt: timestamp('invite_expires_at', { withTimezone: true }),
    tempPassword: text('temp_password'),
    tempPasswordExpiresAt: timestamp('temp_password_expires_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    // Login resolves users by (tenant, email); tenant-less users share tenant_id = null.
    unique('users_tenant_email_uq').on(t.tenantId, t.email).nullsNotDistinct(),
    index('users_email_tenant_idx').on(t.email, t.tenantId),
    index('users_tenant_status_idx').on(t.tenantId, t.status),
    index('users_role_status_idx').on(t.roleId, t.status),
    index('users_status_idx').on(t.status),
    index('users_staff_info_idx').on(t.staffInfoId),
    index('users_admin_profile_idx').on(t.adminProfileId),
    index('users_doctor_profile_idx').on(t.doctorProfileId),
    index('users_nurse_profile_idx').on(t.nurseProfileId),
    index('users_receptionist_profile_idx').on(t.receptionistProfileId),
    index('users_accountant_profile_idx').on(t.accountantProfileId),
    index('users_medical_representative_profile_idx').on(t.medicalRepresentativeProfileId),
    index('users_medical_technologist_profile_idx').on(t.medicalTechnologistProfileId),
    index('users_last_login_idx').on(t.lastLogin.desc()),
    index('users_created_at_idx').on(t.createdAt.desc()),
    index('users_invite_token_hash_idx').on(t.inviteTokenHash).where(sql`${t.inviteTokenHash} is not null`),
    check('users_status_chk', sql`${t.status} in ('active', 'inactive', 'suspended')`),
    // The pre-save hook refused more than one profile; enforce it in the database too.
    check(
      'users_single_profile_chk',
      sql`num_nonnulls(${t.staffInfoId}, ${t.adminProfileId}, ${t.doctorProfileId}, ${t.nurseProfileId}, ${t.receptionistProfileId}, ${t.accountantProfileId}, ${t.medicalRepresentativeProfileId}, ${t.medicalTechnologistProfileId}) <= 1`
    ),
  ]
);

/** users.permissions[] */
export const userPermissions = pgTable(
  'user_permissions',
  {
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    permissionId: idRef('permission_id').notNull().references((): AnyPgColumn => permissions.id),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.permissionId] }),
    index('user_permissions_permission_idx').on(t.permissionId),
  ]
);

// ---------------------------------------------------------------------------------------------
// Shared jsonb shapes for staff profiles (doctors, nurses, receptionists, accountants,
// medical_technologists, admins, staff) and rooms. Dates inside jsonb are ISO strings.
// ---------------------------------------------------------------------------------------------

export type WeeklyScheduleEntry = {
  dayOfWeek: number; // 0 = Sunday
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  isAvailable: boolean;
};

export type AvailabilityOverride = {
  date: string; // ISO
  isAvailable: boolean;
  startTime?: string;
  endTime?: string;
  reason?: string;
};

export type EmergencyContact = {
  name?: string;
  phone?: string;
  relationship?: string;
};

/** internalNotes[] kept as jsonb (every profile except doctors, whose notes are a child table). */
export type ProfileInternalNote = {
  _id?: string; // Mongo subdocument id, kept so notes stay addressable
  note: string;
  createdBy?: string; // users.id
  createdAt: string; // ISO
  isImportant?: boolean;
};

// ---------------------------------------------------------------------------------------------
// roles (models/Role.ts)
// permissions[] -> join table role_permissions. defaultPermissions is a seed template read whole -> jsonb.
// tenant_id is nullable: tenant-less system roles (findTenantRole falls back to them).
// ---------------------------------------------------------------------------------------------

export const ROLE_NAMES = [
  'admin',
  'doctor',
  'nurse',
  'receptionist',
  'accountant',
  'medical-representative',
  'medical-technologist',
] as const;

export const roles = pgTable(
  'roles',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // null = system role
    name: text('name', { enum: ROLE_NAMES }).notNull(),
    displayName: text('display_name').notNull(),
    description: text('description'),
    level: integer('level'),
    isActive: boolean('is_active').notNull().default(true),
    defaultPermissions: jsonb('default_permissions').$type<{ resource: string; actions: string[] }[]>(),
    ...timestamps,
  },
  (t) => [
    // Mongo: unique sparse on (tenantId, name); name is required, so a null tenant counted as a value.
    unique('roles_tenant_name_uq').on(t.tenantId, t.name).nullsNotDistinct(),
    index('roles_level_idx').on(t.level),
    index('roles_tenant_name_active_idx').on(t.tenantId, t.name, t.isActive),
    index('roles_tenant_level_idx').on(t.tenantId, t.level.desc()),
    index('roles_tenant_active_idx').on(t.tenantId, t.isActive),
    check(
      'roles_name_chk',
      sql`${t.name} in ('admin', 'doctor', 'nurse', 'receptionist', 'accountant', 'medical-representative', 'medical-technologist')`
    ),
  ]
);

// ---------------------------------------------------------------------------------------------
// permissions (models/Permission.ts)
// Exactly one of user_id / role_id (the pre-validate hook) -> check constraint.
// tenant_id nullable: optional in the model.
// ---------------------------------------------------------------------------------------------

export const permissions = pgTable(
  'permissions',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    userId: idRef('user_id').references(() => users.id), // Mongoose field: user
    roleId: idRef('role_id').references(() => roles.id), // Mongoose field: role
    resource: text('resource').notNull(),
    actions: text('actions').array().notNull().default(sql`'{}'::text[]`),
    ...timestamps,
  },
  (t) => [
    index('permissions_user_idx').on(t.userId),
    index('permissions_role_idx').on(t.roleId),
    index('permissions_tenant_user_resource_idx').on(t.tenantId, t.userId, t.resource),
    index('permissions_tenant_role_resource_idx').on(t.tenantId, t.roleId, t.resource),
    index('permissions_tenant_resource_idx').on(t.tenantId, t.resource),
    check('permissions_user_xor_role_chk', sql`num_nonnulls(${t.userId}, ${t.roleId}) = 1`),
  ]
);

/** roles.permissions[] */
export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: idRef('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    permissionId: idRef('permission_id')
      .notNull()
      .references(() => permissions.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.roleId, t.permissionId] }),
    index('role_permissions_permission_idx').on(t.permissionId),
  ]
);

// ---------------------------------------------------------------------------------------------
// memberships (models/Membership.ts) - patient loyalty memberships
// transactions[] is $push-ed and $unwind/$sum-ed in insights -> child table membership_transactions.
// referrals[] is $addToSet-ed -> join table membership_referrals.
// benefits / expiryRemindersSent -> arrays. tenant_id nullable: optional in the model.
// ---------------------------------------------------------------------------------------------

export const memberships = pgTable(
  'memberships',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id), // Mongoose field: patient
    membershipNumber: text('membership_number'), // required + generated (MEM-000001); NOT NULL candidate
    tier: text('tier', { enum: ['bronze', 'silver', 'gold', 'platinum'] }).notNull().default('bronze'),
    status: text('status', { enum: ['active', 'inactive', 'expired', 'suspended'] }).notNull().default('active'),
    points: integer('points').notNull().default(0),
    totalPointsEarned: integer('total_points_earned').notNull().default(0),
    totalPointsRedeemed: integer('total_points_redeemed').notNull().default(0),
    joinDate: timestamp('join_date', { withTimezone: true }).notNull().defaultNow(),
    expiryDate: timestamp('expiry_date', { withTimezone: true }),
    renewalDate: timestamp('renewal_date', { withTimezone: true }),
    expiryRemindersSent: integer('expiry_reminders_sent').array(),
    expiryRemindersFor: timestamp('expiry_reminders_for', { withTimezone: true }),
    discountPercentage: numeric('discount_percentage', { precision: 5, scale: 2, mode: 'number' }).notNull().default(0),
    benefits: text('benefits').array().notNull().default(sql`'{}'::text[]`),
    referredById: idRef('referred_by_id').references((): AnyPgColumn => patients.id), // Mongoose field: referredBy
    notes: text('notes'),
    ...timestamps,
  },
  (t) => [
    index('memberships_patient_idx').on(t.patientId),
    index('memberships_tier_idx').on(t.tier),
    index('memberships_status_idx').on(t.status),
    index('memberships_referred_by_idx').on(t.referredById),
    // Mongo: unique sparse (tenantId, patient); patient is required, so a null tenant counted as a value.
    unique('memberships_tenant_patient_uq').on(t.tenantId, t.patientId).nullsNotDistinct(),
    // Mongo: partial unique where membershipNumber is a string.
    uniqueIndex('memberships_tenant_membership_number_uq')
      .on(t.tenantId, t.membershipNumber)
      .where(sql`${t.membershipNumber} is not null`),
    index('memberships_tenant_tier_status_idx').on(t.tenantId, t.tier, t.status),
    index('memberships_tenant_points_idx').on(t.tenantId, t.points.desc()),
    index('memberships_tenant_expiry_date_idx').on(t.tenantId, t.expiryDate),
    check('memberships_tier_chk', sql`${t.tier} in ('bronze', 'silver', 'gold', 'platinum')`),
    check('memberships_status_chk', sql`${t.status} in ('active', 'inactive', 'expired', 'suspended')`),
  ]
);

/** memberships.transactions[] (subdocuments had no _id; the copy generates ids). */
export const membershipTransactions = pgTable(
  'membership_transactions',
  {
    id: idPk(),
    membershipId: idRef('membership_id')
      .notNull()
      .references(() => memberships.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    type: text('type', { enum: ['earn', 'redeem', 'expire', 'adjustment'] }).notNull(),
    points: integer('points').notNull(),
    description: text('description').notNull(),
    relatedEntityType: text('related_entity_type', { enum: ['visit', 'appointment', 'invoice'] }),
    relatedEntityId: idRef('related_entity_id'), // polymorphic (visits / appointments / invoices): no FK
    performedById: idRef('performed_by_id').references(() => users.id), // Mongoose field: performedBy
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('membership_transactions_membership_idx').on(t.membershipId, t.position),
    check('membership_transactions_type_chk', sql`${t.type} in ('earn', 'redeem', 'expire', 'adjustment')`),
    check(
      'membership_transactions_related_entity_type_chk',
      sql`${t.relatedEntityType} in ('visit', 'appointment', 'invoice')`
    ),
  ]
);

/** memberships.referrals[] (patients this member referred). */
export const membershipReferrals = pgTable(
  'membership_referrals',
  {
    membershipId: idRef('membership_id')
      .notNull()
      .references(() => memberships.id, { onDelete: 'cascade' }),
    patientId: idRef('patient_id').notNull().references((): AnyPgColumn => patients.id),
  },
  (t) => [
    primaryKey({ columns: [t.membershipId, t.patientId] }),
    index('membership_referrals_patient_idx').on(t.patientId),
  ]
);

// ---------------------------------------------------------------------------------------------
// settings (models/Settings.ts) - one row per tenant
// Clinic info and prescription fields -> plain columns. Each *Settings section and businessHours
// is read and saved whole -> jsonb (defaults carried over as whole objects).
// repVisitSettings.enabled / .openToAllReps are filtered on (rep clinics route) -> flattened;
// the rest of repVisitSettings stays jsonb.
// queueSettings.displayAdFiles is $push-ed, $pull-ed by url and summed -> child table
// settings_display_ad_files.
// tenant_id nullable: a tenant-less legacy settings row exists (getSettings without a tenant).
// ---------------------------------------------------------------------------------------------

export type SettingsQueueSection = Omit<ISettings['queueSettings'], 'displayAdFiles'>;
/** repVisitSettings without the two flattened flags. */
export type SettingsRepVisitSection = Omit<RepVisitSettings, 'enabled' | 'openToAllReps'>;

const DEFAULT_BUSINESS_HOURS: IBusinessHours[] = [
  { day: 'monday', open: '09:00', close: '17:00', closed: false },
  { day: 'tuesday', open: '09:00', close: '17:00', closed: false },
  { day: 'wednesday', open: '09:00', close: '17:00', closed: false },
  { day: 'thursday', open: '09:00', close: '17:00', closed: false },
  { day: 'friday', open: '09:00', close: '17:00', closed: false },
  { day: 'saturday', open: '09:00', close: '13:00', closed: false },
  { day: 'sunday', open: '09:00', close: '13:00', closed: true },
];

const DEFAULT_APPOINTMENT_SETTINGS: ISettings['appointmentSettings'] = {
  defaultDuration: 30,
  reminderHoursBefore: [24, 2],
  allowOnlineBooking: true,
  teleconsultBooking: false,
  requireConfirmation: false,
  maxAdvanceBookingDays: 90,
  minAdvanceBookingHours: 2,
};

const DEFAULT_COMMUNICATION_SETTINGS: ISettings['communicationSettings'] = {
  smsEnabled: true,
  emailEnabled: false,
  appointmentReminders: true,
  labResultNotifications: true,
  invoiceReminders: true,
};

const DEFAULT_BILLING_SETTINGS: ISettings['billingSettings'] = {
  currency: 'PHP',
  taxRate: 0,
  paymentTerms: 30,
  lateFeePercentage: 0,
  invoicePrefix: 'INV',
  allowPartialPayments: true,
};

const DEFAULT_QUEUE_SETTINGS: SettingsQueueSection = {
  enableQueue: true,
  autoAssignRooms: false,
  estimatedWaitTimeMinutes: 15,
  displayQueuePublicly: false,
  patientSelfCheckIn: false,
  displayVideos: [],
  displayAds: [],
  displayNames: 'first-initial',
  displayByDoctor: false,
  displayTicker: '',
};

const DEFAULT_GENERAL_SETTINGS: ISettings['generalSettings'] = {
  timezone: 'Asia/Manila',
  dateFormat: 'MM/DD/YYYY',
  timeFormat: '12h',
  itemsPerPage: 20,
  enableAuditLog: true,
  sessionTimeoutMinutes: 480,
};

const DEFAULT_INTEGRATION_SETTINGS: ISettings['integrationSettings'] = {
  twilioEnabled: false,
  smtpEnabled: false,
};

const DEFAULT_AUTOMATION_SETTINGS: ISettings['automationSettings'] = {
  autoInvoiceGeneration: true,
  autoPaymentReminders: true,
  autoLowStockAlerts: true,
  autoLabNotifications: true,
  autoExpiryMonitoring: true,
  autoAppointmentConfirmation: true,
  autoPrescriptionRefills: true,
  autoFollowupScheduling: true,
  autoDailyReports: true,
  autoWelcomeMessages: true,
  autoVisitSummaries: true,
  autoNoShowHandling: true,
  autoWaitlistManagement: true,
  autoBirthdayGreetings: true,
  autoHealthReminders: true,
  autoFeedbackCollection: true,
  autoRecurringAppointments: true,
  autoMedicationAdherence: true,
  autoBroadcastMessaging: true,
  autoPeriodicReports: true,
  autoStaffPerformanceReports: true,
  autoInsuranceVerification: true,
  autoQueueOptimization: false,
  autoCallNextPatient: false,
  autoDataRetention: true,
  autoSmartAssignment: true,
  autoInventoryReordering: true,
  autoPrescriptionExpiryWarnings: true,
  autoDocumentExpiryTracking: true,
  autoCancellationPolicies: true,
  autoFrontDeskCatchUp: true,
};

const DEFAULT_DISPLAY_SETTINGS: ISettings['displaySettings'] = {
  theme: 'light',
  sidebarCollapsed: false,
  showNotifications: true,
};

const DEFAULT_PHILHEALTH_SETTINGS: NonNullable<ISettings['philhealthSettings']> = {
  enabled: false,
  hciAccreditationNo: '',
  filingDays: 60,
};

const DEFAULT_BIR_SETTINGS: NonNullable<ISettings['birSettings']> = {
  enabled: false,
  regime: 'non_vat',
  vatRate: 12,
  pricesIncludeVat: true,
  professionalFeeVatClass: 'vatable',
  registeredName: '',
  branchCode: '00000',
  permitNumber: '',
  permitIssuedOn: '',
  serialPrefix: '',
  serialStart: 1,
  serialEnd: 0,
};

const DEFAULT_REP_VISIT_SECTION: SettingsRepVisitSection = {
  slotMinutes: 15,
  maxAdvanceDays: 30,
  windows: [],
  instructions: '',
};

export const settings = pgTable(
  'settings',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // null = legacy tenant-less row

    // clinic information
    clinicName: text('clinic_name').notNull().default('MyClinicSoft'),
    clinicAddress: text('clinic_address').default(''),
    clinicPhone: text('clinic_phone').default(''),
    clinicEmail: text('clinic_email').default(''),
    clinicWebsite: text('clinic_website').default(''),
    taxId: text('tax_id').default(''),
    licenseNumber: text('license_number').default(''),
    ptr: text('ptr').default(''),

    businessHours: jsonb('business_hours').$type<IBusinessHours[]>().default(DEFAULT_BUSINESS_HOURS),
    appointmentSettings: jsonb('appointment_settings')
      .$type<ISettings['appointmentSettings']>()
      .default(DEFAULT_APPOINTMENT_SETTINGS),
    communicationSettings: jsonb('communication_settings')
      .$type<ISettings['communicationSettings']>()
      .default(DEFAULT_COMMUNICATION_SETTINGS),
    billingSettings: jsonb('billing_settings').$type<ISettings['billingSettings']>().default(DEFAULT_BILLING_SETTINGS),
    queueSettings: jsonb('queue_settings').$type<SettingsQueueSection>().default(DEFAULT_QUEUE_SETTINGS),
    generalSettings: jsonb('general_settings').$type<ISettings['generalSettings']>().default(DEFAULT_GENERAL_SETTINGS),
    integrationSettings: jsonb('integration_settings')
      .$type<ISettings['integrationSettings']>()
      .default(DEFAULT_INTEGRATION_SETTINGS),
    automationSettings: jsonb('automation_settings')
      .$type<ISettings['automationSettings']>()
      .default(DEFAULT_AUTOMATION_SETTINGS),
    displaySettings: jsonb('display_settings').$type<ISettings['displaySettings']>().default(DEFAULT_DISPLAY_SETTINGS),

    // prescription settings
    prescriptionDigitalSignatureEnabled: boolean('prescription_digital_signature_enabled').default(true),
    prescriptionPaperSize: text('prescription_paper_size', { enum: ['A5', 'A4'] }).default('A4'),

    philhealthSettings: jsonb('philhealth_settings')
      .$type<NonNullable<ISettings['philhealthSettings']>>()
      .default(DEFAULT_PHILHEALTH_SETTINGS),
    birSettings: jsonb('bir_settings').$type<NonNullable<ISettings['birSettings']>>().default(DEFAULT_BIR_SETTINGS),

    // repVisitSettings (lib/rep-visit-rules.ts); enabled / openToAllReps are filtered on
    repVisitEnabled: boolean('rep_visit_enabled').notNull().default(false),
    repVisitOpenToAllReps: boolean('rep_visit_open_to_all_reps').notNull().default(false),
    repVisitSettings: jsonb('rep_visit_settings').$type<SettingsRepVisitSection>().default(DEFAULT_REP_VISIT_SECTION),

    ...timestamps,
  },
  (t) => [
    // One settings row per tenant; Mongo's sparse unique also allowed only one tenant-less row.
    unique('settings_tenant_uq').on(t.tenantId).nullsNotDistinct(),
    check('settings_prescription_paper_size_chk', sql`${t.prescriptionPaperSize} in ('A5', 'A4')`),
  ]
);

/** settings.queueSettings.displayAdFiles[] (waiting-room ad images on Cloudinary). */
export const settingsDisplayAdFiles = pgTable(
  'settings_display_ad_files',
  {
    id: idPk(),
    settingsId: idRef('settings_id')
      .notNull()
      .references(() => settings.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    bytes: integer('bytes').notNull().default(0),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('settings_display_ad_files_settings_idx').on(t.settingsId)]
);

// ---------------------------------------------------------------------------------------------
// specializations (models/Specialization.ts) - global, shared by all tenants (no tenant_id)
// ---------------------------------------------------------------------------------------------

export const specializations = pgTable(
  'specializations',
  {
    id: idPk(),
    name: text('name').notNull(),
    description: text('description'),
    category: text('category'),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('specializations_name_uq').on(t.name),
    index('specializations_active_idx').on(t.active),
    index('specializations_category_active_idx').on(t.category, t.active),
    // search: pg_trgm on name
  ]
);

// ---------------------------------------------------------------------------------------------
// Staff profiles. Common rules:
// - tenant_id nullable (optional in every model, "backward compatibility").
// - (tenant_id, email) unique with NULLS NOT DISTINCT: Mongo's sparse unique indexed every doc
//   (email is required), so tenant-less profiles shared one email namespace.
// - schedule / availabilityOverrides are replaced whole and filtered in JS -> jsonb.
// - emergencyContact, performanceMetrics -> jsonb (never queried).
// - internalNotes -> jsonb, except doctors (pushed, deleted by note id, createdBy populated)
//   -> child table doctor_internal_notes.
// ---------------------------------------------------------------------------------------------

// doctors (models/Doctor.ts)
// signature.image is select:false and $set by dotted path -> flattened signature_* columns.

export type DoctorPerformanceMetrics = {
  totalAppointments: number;
  completedAppointments: number;
  cancelledAppointments: number;
  noShowAppointments: number;
  averageRating?: number;
  lastUpdated: string; // ISO
};

export const doctors = pgTable(
  'doctors',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone'), // required in the model; NOT NULL candidate
    specializationId: idRef('specialization_id').references(() => specializations.id), // required; NOT NULL candidate
    licenseNumber: text('license_number'), // required in the model; NOT NULL candidate
    ptr: text('ptr').default(''),
    ptrNumber: text('ptr_number'),
    philhealthPan: text('philhealth_pan'),
    s2Number: text('s2_number'),
    signatureImage: text('signature_image'), // select:false in Mongoose
    signatureUpdatedAt: timestamp('signature_updated_at', { withTimezone: true }),
    schedule: jsonb('schedule').$type<WeeklyScheduleEntry[]>().notNull().default([]),
    availabilityOverrides: jsonb('availability_overrides').$type<AvailabilityOverride[]>().notNull().default([]),
    performanceMetrics: jsonb('performance_metrics').$type<DoctorPerformanceMetrics>(),
    title: text('title'),
    qualifications: text('qualifications').array().notNull().default(sql`'{}'::text[]`),
    bio: text('bio'),
    department: text('department'),
    status: text('status', { enum: ['active', 'inactive', 'on-leave'] }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    index('doctors_specialization_idx').on(t.specializationId),
    unique('doctors_tenant_email_uq').on(t.tenantId, t.email).nullsNotDistinct(),
    uniqueIndex('doctors_tenant_license_number_uq')
      .on(t.tenantId, t.licenseNumber)
      .where(sql`${t.licenseNumber} is not null`),
    index('doctors_tenant_ptr_idx').on(t.tenantId, t.ptr),
    index('doctors_tenant_specialization_status_idx').on(t.tenantId, t.specializationId, t.status),
    index('doctors_tenant_department_status_idx').on(t.tenantId, t.department, t.status),
    index('doctors_tenant_status_idx').on(t.tenantId, t.status),
    check('doctors_status_chk', sql`${t.status} in ('active', 'inactive', 'on-leave')`),
  ]
);

/** doctors.internalNotes[]; id is the note subdocument _id (DELETE addresses notes by it). */
export const doctorInternalNotes = pgTable(
  'doctor_internal_notes',
  {
    id: idPk(),
    doctorId: idRef('doctor_id')
      .notNull()
      .references(() => doctors.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    note: text('note').notNull(),
    createdById: idRef('created_by_id').references(() => users.id), // Mongoose field: createdBy
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    isImportant: boolean('is_important').notNull().default(false),
  },
  (t) => [index('doctor_internal_notes_doctor_idx').on(t.doctorId, t.position)]
);

// nurses (models/Nurse.ts)

export const nurses = pgTable(
  'nurses',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone'), // required in the model; NOT NULL candidate
    employeeId: text('employee_id'),
    licenseNumber: text('license_number'),
    department: text('department'),
    specialization: text('specialization'), // free text, not a specializations FK
    hireDate: timestamp('hire_date', { withTimezone: true }),
    address: text('address'),
    schedule: jsonb('schedule').$type<WeeklyScheduleEntry[]>().notNull().default([]),
    availabilityOverrides: jsonb('availability_overrides').$type<AvailabilityOverride[]>().notNull().default([]),
    emergencyContact: jsonb('emergency_contact').$type<EmergencyContact>(),
    internalNotes: jsonb('internal_notes').$type<ProfileInternalNote[]>().notNull().default([]),
    performanceMetrics: jsonb('performance_metrics').$type<{
      totalVisits: number;
      completedVisits: number;
      cancelledVisits: number;
      lastUpdated: string;
    }>(),
    title: text('title'),
    qualifications: text('qualifications').array().notNull().default(sql`'{}'::text[]`),
    bio: text('bio'),
    status: text('status', { enum: ['active', 'inactive', 'on-leave'] }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    unique('nurses_tenant_email_uq').on(t.tenantId, t.email).nullsNotDistinct(),
    index('nurses_tenant_employee_id_idx').on(t.tenantId, t.employeeId),
    index('nurses_tenant_license_number_idx').on(t.tenantId, t.licenseNumber),
    index('nurses_tenant_department_status_idx').on(t.tenantId, t.department, t.status),
    index('nurses_tenant_specialization_status_idx').on(t.tenantId, t.specialization, t.status),
    index('nurses_tenant_status_idx').on(t.tenantId, t.status),
    index('nurses_tenant_created_at_idx').on(t.tenantId, t.createdAt.desc()),
    check('nurses_status_chk', sql`${t.status} in ('active', 'inactive', 'on-leave')`),
  ]
);

// receptionists (models/Receptionist.ts)

export const receptionists = pgTable(
  'receptionists',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone'), // required in the model; NOT NULL candidate
    employeeId: text('employee_id'),
    department: text('department'),
    hireDate: timestamp('hire_date', { withTimezone: true }),
    address: text('address'),
    schedule: jsonb('schedule').$type<WeeklyScheduleEntry[]>().notNull().default([]),
    availabilityOverrides: jsonb('availability_overrides').$type<AvailabilityOverride[]>().notNull().default([]),
    emergencyContact: jsonb('emergency_contact').$type<EmergencyContact>(),
    internalNotes: jsonb('internal_notes').$type<ProfileInternalNote[]>().notNull().default([]),
    performanceMetrics: jsonb('performance_metrics').$type<{
      totalAppointments: number;
      scheduledAppointments: number;
      cancelledAppointments: number;
      lastUpdated: string;
    }>(),
    title: text('title'),
    bio: text('bio'),
    status: text('status', { enum: ['active', 'inactive', 'on-leave'] }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    unique('receptionists_tenant_email_uq').on(t.tenantId, t.email).nullsNotDistinct(),
    index('receptionists_tenant_employee_id_idx').on(t.tenantId, t.employeeId),
    index('receptionists_tenant_department_status_idx').on(t.tenantId, t.department, t.status),
    index('receptionists_tenant_status_idx').on(t.tenantId, t.status),
    index('receptionists_tenant_created_at_idx').on(t.tenantId, t.createdAt.desc()),
    check('receptionists_status_chk', sql`${t.status} in ('active', 'inactive', 'on-leave')`),
  ]
);

// accountants (models/Accountant.ts)

export const accountants = pgTable(
  'accountants',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone'), // required in the model; NOT NULL candidate
    employeeId: text('employee_id'),
    department: text('department'),
    hireDate: timestamp('hire_date', { withTimezone: true }),
    address: text('address'),
    certification: text('certification'),
    licenseNumber: text('license_number'),
    schedule: jsonb('schedule').$type<WeeklyScheduleEntry[]>().notNull().default([]),
    availabilityOverrides: jsonb('availability_overrides').$type<AvailabilityOverride[]>().notNull().default([]),
    emergencyContact: jsonb('emergency_contact').$type<EmergencyContact>(),
    internalNotes: jsonb('internal_notes').$type<ProfileInternalNote[]>().notNull().default([]),
    performanceMetrics: jsonb('performance_metrics').$type<{
      totalInvoices: number;
      processedInvoices: number;
      totalRevenue: number;
      lastUpdated: string;
    }>(),
    title: text('title'),
    bio: text('bio'),
    status: text('status', { enum: ['active', 'inactive', 'on-leave'] }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    unique('accountants_tenant_email_uq').on(t.tenantId, t.email).nullsNotDistinct(),
    index('accountants_tenant_employee_id_idx').on(t.tenantId, t.employeeId),
    index('accountants_tenant_license_number_idx').on(t.tenantId, t.licenseNumber),
    index('accountants_tenant_department_status_idx').on(t.tenantId, t.department, t.status),
    index('accountants_tenant_status_idx').on(t.tenantId, t.status),
    index('accountants_tenant_created_at_idx').on(t.tenantId, t.createdAt.desc()),
    check('accountants_status_chk', sql`${t.status} in ('active', 'inactive', 'on-leave')`),
  ]
);

// medical_technologists (models/MedicalTechnologist.ts)

export const medicalTechnologists = pgTable(
  'medical_technologists',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone'), // required in the model; NOT NULL candidate
    employeeId: text('employee_id'),
    department: text('department'),
    hireDate: timestamp('hire_date', { withTimezone: true }),
    address: text('address'),
    title: text('title'),
    specialization: text('specialization'), // free text
    licenseNumber: text('license_number'),
    emergencyContact: jsonb('emergency_contact').$type<EmergencyContact>(),
    internalNotes: jsonb('internal_notes').$type<ProfileInternalNote[]>().notNull().default([]),
    bio: text('bio'),
    status: text('status', { enum: ['active', 'inactive', 'on-leave'] }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    unique('medical_technologists_tenant_email_uq').on(t.tenantId, t.email).nullsNotDistinct(),
    index('medical_technologists_tenant_employee_id_idx').on(t.tenantId, t.employeeId),
    index('medical_technologists_tenant_license_number_idx').on(t.tenantId, t.licenseNumber),
    index('medical_technologists_tenant_status_idx').on(t.tenantId, t.status),
    index('medical_technologists_tenant_created_at_idx').on(t.tenantId, t.createdAt.desc()),
    check('medical_technologists_status_chk', sql`${t.status} in ('active', 'inactive', 'on-leave')`),
  ]
);

// admins (models/Admin.ts)

export const admins = pgTable(
  'admins',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone'),
    title: text('title'),
    department: text('department'),
    accessLevel: text('access_level', { enum: ['full', 'limited'] }).default('full'),
    internalNotes: jsonb('internal_notes').$type<ProfileInternalNote[]>().notNull().default([]),
    bio: text('bio'),
    status: text('status', { enum: ['active', 'inactive', 'suspended'] }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    unique('admins_tenant_email_uq').on(t.tenantId, t.email).nullsNotDistinct(),
    index('admins_tenant_status_idx').on(t.tenantId, t.status),
    index('admins_tenant_department_status_idx').on(t.tenantId, t.department, t.status),
    index('admins_tenant_access_level_status_idx').on(t.tenantId, t.accessLevel, t.status),
    check('admins_status_chk', sql`${t.status} in ('active', 'inactive', 'suspended')`),
    check('admins_access_level_chk', sql`${t.accessLevel} in ('full', 'limited')`),
  ]
);

// staff (models/Staff.ts) - legacy generic staff profile (users.staff_info_id)

export const staff = pgTable(
  'staff',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone'), // required in the model; NOT NULL candidate
    staffType: text('staff_type', { enum: ['nurse', 'receptionist', 'accountant', 'employee', 'staff'] }),
    employeeId: text('employee_id'),
    department: text('department'),
    position: text('position'),
    hireDate: timestamp('hire_date', { withTimezone: true }),
    address: text('address'),
    emergencyContact: jsonb('emergency_contact').$type<EmergencyContact>(),
    status: text('status', { enum: ['active', 'inactive', 'on-leave'] }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    unique('staff_tenant_email_uq').on(t.tenantId, t.email).nullsNotDistinct(),
    index('staff_tenant_employee_id_idx').on(t.tenantId, t.employeeId),
    index('staff_tenant_department_idx').on(t.tenantId, t.department),
    index('staff_tenant_position_idx').on(t.tenantId, t.position),
    index('staff_tenant_status_idx').on(t.tenantId, t.status),
    check('staff_status_chk', sql`${t.status} in ('active', 'inactive', 'on-leave')`),
    check('staff_staff_type_chk', sql`${t.staffType} in ('nurse', 'receptionist', 'accountant', 'employee', 'staff')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// rooms (models/Room.ts)
// schedule / availabilityOverrides -> jsonb (read whole); equipment / amenities -> text[].
// tenant_id nullable: optional in the model.
// ---------------------------------------------------------------------------------------------

export const rooms = pgTable(
  'rooms',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // optional in the model
    name: text('name').notNull(),
    roomNumber: text('room_number'),
    floor: integer('floor'),
    building: text('building'),
    roomType: text('room_type', { enum: ['consultation', 'examination', 'procedure', 'surgery', 'other'] })
      .notNull()
      .default('consultation'),
    capacity: integer('capacity'),
    equipment: text('equipment').array().notNull().default(sql`'{}'::text[]`),
    amenities: text('amenities').array().notNull().default(sql`'{}'::text[]`),
    status: text('status', { enum: ['available', 'occupied', 'maintenance', 'unavailable'] })
      .notNull()
      .default('available'),
    notes: text('notes'),
    schedule: jsonb('schedule').$type<WeeklyScheduleEntry[]>().notNull().default([]),
    availabilityOverrides: jsonb('availability_overrides')
      .$type<Pick<AvailabilityOverride, 'date' | 'isAvailable' | 'reason'>[]>()
      .notNull()
      .default([]),
    ...timestamps,
  },
  (t) => [
    index('rooms_room_type_idx').on(t.roomType),
    index('rooms_tenant_room_type_status_idx').on(t.tenantId, t.roomType, t.status),
    index('rooms_tenant_status_idx').on(t.tenantId, t.status),
    unique('rooms_tenant_name_uq').on(t.tenantId, t.name).nullsNotDistinct(),
    check('rooms_room_type_chk', sql`${t.roomType} in ('consultation', 'examination', 'procedure', 'surgery', 'other')`),
    check('rooms_status_chk', sql`${t.status} in ('available', 'occupied', 'maintenance', 'unavailable')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// api_keys (models/ApiKey.ts) - public REST API keys; only the secret's SHA-256 is stored.
// ---------------------------------------------------------------------------------------------

export const apiKeys = pgTable(
  'api_keys',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    name: text('name').notNull(),
    keyId: text('key_id').notNull(),
    secretHash: text('secret_hash').notNull(), // select:false in Mongoose
    preview: text('preview').notNull(),
    scopes: text('scopes').array().$type<ApiScope[]>().notNull().default(sql`'{}'::text[]`),
    createdById: idRef('created_by_id').references(() => users.id), // Mongoose field: createdBy
    createdByEmail: text('created_by_email'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('api_keys_tenant_idx').on(t.tenantId),
    uniqueIndex('api_keys_key_id_uq').on(t.keyId),
    check(
      'api_keys_scopes_chk',
      sql`${t.scopes} <@ array['patients:read', 'patients:write', 'appointments:read', 'appointments:write', 'doctors:read', 'invoices:read']::text[]`
    ),
  ]
);
