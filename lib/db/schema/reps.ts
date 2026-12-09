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
import type { VisitBrief } from '@/lib/rep-ai-schema';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { inventoryItems, products } from './inventory';

/**
 * Medical-rep domain: reps, their clinics, visits, teams, referral codes, AI usage, app sign-ups,
 * access requests, deliveries and stock links. Notes: docs/postgres-migration/reps.md.
 */

// ---------------------------------------------------------------------------------------------
// medical_representatives (models/MedicalRepresentative.ts)
// tenantIds[] -> join table rep_tenants.
// subscription.*, teamInvite.* and performanceMetrics.* are $set / $inc-ed by dotted path and
// teamInvite.teamId is queried -> flattened columns.
// subscription.paymentHistory is filtered ($ne paymentId) and $push-ed -> child table
// medical_representative_payments.
// availability, availabilityOverrides and internalNotes are replaced or read whole -> jsonb.
// ---------------------------------------------------------------------------------------------

export type RepAvailability = {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  isAvailable: boolean;
};

export type RepAvailabilityOverride = {
  date: string; // ISO date-time
  isAvailable: boolean;
  startTime?: string;
  endTime?: string;
  reason?: string;
};

export type RepInternalNote = {
  _id?: string;
  note: string;
  createdBy?: string; // users.id
  createdAt: string; // ISO date-time
  isImportant?: boolean;
};

export const medicalRepresentatives = pgTable(
  'medical_representatives',
  {
    id: idPk(),
    userId: idRef('user_id').references(() => users.id),

    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone').notNull(),
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
    activationTokenHash: text('activation_token_hash'), // select:false in Mongoose
    activationTokenExpiresAt: timestamp('activation_token_expires_at', { withTimezone: true }),
    activationCheckoutId: text('activation_checkout_id'),

    company: text('company').notNull(),
    territory: text('territory'),
    products: text('products').array(),

    availability: jsonb('availability').$type<RepAvailability[]>(),
    availabilityOverrides: jsonb('availability_overrides').$type<RepAvailabilityOverride[]>(),
    internalNotes: jsonb('internal_notes').$type<RepInternalNote[]>(),

    // performanceMetrics ($inc-ed in lib/rep-visits.ts)
    performanceTotalVisits: integer('performance_total_visits').default(0),
    performanceCompletedVisits: integer('performance_completed_visits').default(0),
    performanceCancelledVisits: integer('performance_cancelled_visits').default(0),
    performanceLastUpdated: timestamp('performance_last_updated', { withTimezone: true }).defaultNow(),

    title: text('title'),
    bio: text('bio'),
    status: text('status', { enum: ['active', 'inactive', 'on-leave'] }).notNull().default('inactive'),
    inviteDeferred: boolean('invite_deferred'),

    // activation and payment
    isActivated: boolean('is_activated').notNull().default(false),
    activationDate: timestamp('activation_date', { withTimezone: true }),
    paymentStatus: text('payment_status', { enum: ['pending', 'completed', 'failed', 'refunded'] })
      .notNull()
      .default('pending'),
    paymentDate: timestamp('payment_date', { withTimezone: true }),
    paymentAmount: numeric('payment_amount', { precision: 12, scale: 2, mode: 'number' }),
    paymentMethod: text('payment_method'),
    paymentReference: text('payment_reference'),

    // subscription (lib/rep-billing.ts)
    subscriptionBillingCycle: text('subscription_billing_cycle', { enum: ['monthly', 'yearly'] }).default('monthly'),
    subscriptionPlan: text('subscription_plan', { enum: ['standard', 'pro'] }), // null = standard
    subscriptionExpiresAt: timestamp('subscription_expires_at', { withTimezone: true }),
    subscriptionLastPaymentId: text('subscription_last_payment_id'),

    // team (models/RepTeam.ts)
    teamId: idRef('team_id').references(() => repTeams.id),
    // teamInvite (all null when there is no pending invite)
    teamInviteTeamId: idRef('team_invite_team_id').references(() => repTeams.id),
    teamInviteInvitedBy: idRef('team_invite_invited_by').references(() => users.id),
    teamInviteInvitedAt: timestamp('team_invite_invited_at', { withTimezone: true }),

    lastLogin: timestamp('last_login', { withTimezone: true }),
    profileImage: text('profile_image'), // base64 data URI, up to 2 MB
    notificationsEnabled: boolean('notifications_enabled').default(true),
    emailNotifications: boolean('email_notifications').default(true),

    ...timestamps,
  },
  (t) => [
    // Mongo: unique (tenantIds, email), multikey + sparse. In practice one rep account per email:
    // every create/update route checks MedicalRepresentative.exists({ email }) globally and links
    // the existing rep to the clinic instead. A global unique index keeps that intent.
    uniqueIndex('medical_representatives_email_uq').on(t.email),
    // Mongo (tenantIds, company, status), (tenantIds, status), (tenantIds, createdAt -1): the
    // tenant part moves to rep_tenants; the rest stays here.
    index('medical_representatives_company_status_idx').on(t.company, t.status),
    index('medical_representatives_status_idx').on(t.status),
    index('medical_representatives_created_at_idx').on(t.createdAt.desc()),
    index('medical_representatives_user_idx').on(t.userId),
    index('medical_representatives_is_activated_idx').on(t.isActivated),
    index('medical_representatives_payment_status_idx').on(t.paymentStatus),
    index('medical_representatives_team_idx').on(t.teamId),
    index('medical_representatives_team_invite_team_idx')
      .on(t.teamInviteTeamId)
      .where(sql`${t.teamInviteTeamId} is not null`),
    index('medical_representatives_activation_token_hash_idx')
      .on(t.activationTokenHash)
      .where(sql`${t.activationTokenHash} is not null`),
    // Sign-in by texted code: verified numbers only.
    index('medical_representatives_verified_phone_idx')
      .on(t.phone)
      .where(sql`${t.phoneVerifiedAt} is not null`),
    check('medical_representatives_status_chk', sql`${t.status} in ('active', 'inactive', 'on-leave')`),
    check(
      'medical_representatives_payment_status_chk',
      sql`${t.paymentStatus} in ('pending', 'completed', 'failed', 'refunded')`
    ),
    check('medical_representatives_payment_amount_chk', sql`${t.paymentAmount} >= 0`),
    check(
      'medical_representatives_subscription_billing_cycle_chk',
      sql`${t.subscriptionBillingCycle} in ('monthly', 'yearly')`
    ),
    check('medical_representatives_subscription_plan_chk', sql`${t.subscriptionPlan} in ('standard', 'pro')`),
  ]
);

/** medical_representatives.tenantIds[]: the clinics a rep works with. */
export const repTenants = pgTable(
  'rep_tenants',
  {
    repId: idRef('rep_id')
      .notNull()
      .references(() => medicalRepresentatives.id, { onDelete: 'cascade' }),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.repId, t.tenantId] }), index('rep_tenants_tenant_idx').on(t.tenantId)]
);

/** medical_representatives.subscription.paymentHistory[] */
export const medicalRepresentativePayments = pgTable(
  'medical_representative_payments',
  {
    id: idPk(),
    repId: idRef('rep_id')
      .notNull()
      .references(() => medicalRepresentatives.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    paymentId: text('payment_id').notNull(),
    amount: numeric('amount', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    billingCycle: text('billing_cycle', { enum: ['monthly', 'yearly'] }).notNull(),
    plan: text('plan', { enum: ['standard', 'pro'] }),
    paidAt: timestamp('paid_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('medical_representative_payments_rep_idx').on(t.repId, t.position),
    // Replaces the `'subscription.paymentHistory.paymentId': { $ne }` guard on the $push:
    // a payment applies to a rep once.
    unique('medical_representative_payments_rep_payment_uq').on(t.repId, t.paymentId),
    check('medical_representative_payments_billing_cycle_chk', sql`${t.billingCycle} in ('monthly', 'yearly')`),
    check('medical_representative_payments_plan_chk', sql`${t.plan} in ('standard', 'pro')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// medical_representative_visits (models/MedicalRepresentativeVisit.ts)
// productIds[] -> join table medical_representative_visit_products.
// aiBrief is read and written whole (select:false) -> jsonb.
// ---------------------------------------------------------------------------------------------

export const REP_VISIT_STATUSES = ['requested', 'scheduled', 'declined', 'completed', 'cancelled', 'no-show'] as const;

export const medicalRepresentativeVisits = pgTable(
  'medical_representative_visits',
  {
    id: idPk(),
    // The rep's own tenant scope: usually none (reps are tenant-less), so nullable.
    tenantId: idRef('tenant_id').references(() => tenants.id),
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id),
    medicalRepresentativeId: idRef('medical_representative_id').references(() => medicalRepresentatives.id),
    // The clinic the visit is booked with; null for the rep's own log entries.
    clinicId: idRef('clinic_id').references(() => tenants.id),
    linkedClinicId: idRef('linked_clinic_id').references(() => tenants.id),
    clinicName: text('clinic_name').notNull(),
    clinicLocation: text('clinic_location').notNull(),
    purpose: text('purpose').notNull(),
    date: timestamp('date', { withTimezone: true }).notNull(),
    time: text('time').notNull(),
    duration: integer('duration').default(60),
    status: text('status', { enum: REP_VISIT_STATUSES }).notNull().default('scheduled'),
    notes: text('notes'),
    clinicNote: text('clinic_note'),
    respondedBy: idRef('responded_by').references(() => users.id),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
    checkedInAt: timestamp('checked_in_at', { withTimezone: true }),
    checkedInBy: idRef('checked_in_by').references(() => users.id),
    cancelledBy: text('cancelled_by', { enum: ['rep', 'clinic'] }),
    reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true }),
    aiBrief: jsonb('ai_brief').$type<{ brief: VisitBrief; generatedAt: string }>(), // select:false in Mongoose
    ...timestamps,
  },
  (t) => [
    index('medical_representative_visits_user_idx').on(t.userId),
    index('medical_representative_visits_rep_idx').on(t.medicalRepresentativeId),
    index('medical_representative_visits_clinic_name_idx').on(t.clinicName),
    index('medical_representative_visits_date_idx').on(t.date),
    index('medical_representative_visits_status_idx').on(t.status),
    index('medical_representative_visits_tenant_user_date_idx').on(t.tenantId, t.userId, t.date.desc()),
    // search: pg_trgm on clinic_name, clinic_location, purpose (Mongo text index, prefixed by tenantId)
    // The clinic's rep-visit list and slot capacity checks.
    index('medical_representative_visits_clinic_date_status_idx')
      .on(t.clinicId, t.date, t.status)
      .where(sql`${t.clinicId} is not null`),
    index('medical_representative_visits_linked_clinic_idx')
      .on(t.linkedClinicId)
      .where(sql`${t.linkedClinicId} is not null`),
    check(
      'medical_representative_visits_status_chk',
      sql`${t.status} in ('requested', 'scheduled', 'declined', 'completed', 'cancelled', 'no-show')`
    ),
    check('medical_representative_visits_cancelled_by_chk', sql`${t.cancelledBy} in ('rep', 'clinic')`),
  ]
);

/** medical_representative_visits.productIds[] (position keeps the rep's order). */
export const medicalRepresentativeVisitProducts = pgTable(
  'medical_representative_visit_products',
  {
    visitId: idRef('visit_id')
      .notNull()
      .references(() => medicalRepresentativeVisits.id, { onDelete: 'cascade' }),
    productId: idRef('product_id').notNull().references((): AnyPgColumn => products.id),
    position: integer('position').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.visitId, t.productId] }),
    index('medical_representative_visit_products_product_idx').on(t.productId),
  ]
);

// ---------------------------------------------------------------------------------------------
// rep_teams (models/RepTeam.ts)
// managerUserIds[] -> join table rep_team_managers. subscription.* $set by dotted path -> columns.
// subscription.paymentHistory is filtered ($ne paymentId) and $push-ed -> child table rep_team_payments.
// ---------------------------------------------------------------------------------------------

export const repTeams = pgTable(
  'rep_teams',
  {
    id: idPk(),
    name: text('name').notNull(),
    subscriptionSeats: integer('subscription_seats').default(0),
    subscriptionBillingCycle: text('subscription_billing_cycle', { enum: ['monthly', 'yearly'] }).default('monthly'),
    subscriptionExpiresAt: timestamp('subscription_expires_at', { withTimezone: true }),
    subscriptionLastPaymentId: text('subscription_last_payment_id'),
    ...timestamps,
  },
  (t) => [
    check('rep_teams_subscription_seats_chk', sql`${t.subscriptionSeats} >= 0`),
    check('rep_teams_subscription_billing_cycle_chk', sql`${t.subscriptionBillingCycle} in ('monthly', 'yearly')`),
  ]
);

/** rep_teams.managerUserIds[] (position 0 = the creator). */
export const repTeamManagers = pgTable(
  'rep_team_managers',
  {
    teamId: idRef('team_id')
      .notNull()
      .references(() => repTeams.id, { onDelete: 'cascade' }),
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index('rep_team_managers_user_idx').on(t.userId)]
);

/** rep_teams.subscription.paymentHistory[] */
export const repTeamPayments = pgTable(
  'rep_team_payments',
  {
    id: idPk(),
    teamId: idRef('team_id')
      .notNull()
      .references(() => repTeams.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    paymentId: text('payment_id').notNull(),
    amount: numeric('amount', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    seats: integer('seats').notNull(),
    billingCycle: text('billing_cycle', { enum: ['monthly', 'yearly'] }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('rep_team_payments_team_idx').on(t.teamId, t.position),
    // Replaces the `$ne paymentId` guard on the $push: a payment applies to a team once.
    unique('rep_team_payments_team_payment_uq').on(t.teamId, t.paymentId),
    check('rep_team_payments_billing_cycle_chk', sql`${t.billingCycle} in ('monthly', 'yearly')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// rep_referral_codes (models/RepReferralCode.ts)
// ---------------------------------------------------------------------------------------------

export const repReferralCodes = pgTable(
  'rep_referral_codes',
  {
    id: idPk(),
    code: text('code').notNull(),
    repId: idRef('rep_id')
      .notNull()
      .references(() => medicalRepresentatives.id),
    source: text('source', { enum: ['rep', 'platform'] }).notNull(),
    status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
    label: text('label'),
    maxUses: integer('max_uses'),
    uses: integer('uses').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdBy: text('created_by').notNull(), // platform admin email, or "rep"
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('rep_referral_codes_code_uq').on(t.code),
    index('rep_referral_codes_rep_created_at_idx').on(t.repId, t.createdAt.desc()),
    // One active personal code per rep (Mongo: one_active_rep_code).
    uniqueIndex('rep_referral_codes_one_active_rep_code_uq')
      .on(t.repId)
      .where(sql`${t.source} = 'rep' and ${t.status} = 'active'`),
    check('rep_referral_codes_source_chk', sql`${t.source} in ('rep', 'platform')`),
    check('rep_referral_codes_status_chk', sql`${t.status} in ('active', 'disabled')`),
    check('rep_referral_codes_code_format_chk', sql`${t.code} ~ '^[A-Z0-9][A-Z0-9-]{2,22}[A-Z0-9]$'`),
    check('rep_referral_codes_max_uses_chk', sql`${t.maxUses} >= 1`),
    check('rep_referral_codes_uses_chk', sql`${t.uses} >= 0`),
  ]
);

// ---------------------------------------------------------------------------------------------
// rep_ai_usages (models/RepAiUsage.ts)
// byFeature is a free-form counter map -> jsonb.
// ---------------------------------------------------------------------------------------------

export const repAiUsages = pgTable(
  'rep_ai_usages',
  {
    id: idPk(),
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id),
    month: text('month').notNull(), // "YYYY-MM" in Asia/Manila
    actions: integer('actions').notNull().default(0),
    byFeature: jsonb('by_feature').$type<Record<string, number>>().notNull().default({}),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    ...timestamps,
  },
  (t) => [
    // One row per rep per month; the allowance check relies on it.
    uniqueIndex('rep_ai_usages_user_month_uq').on(t.userId, t.month),
    check('rep_ai_usages_month_format_chk', sql`${t.month} ~ '^[0-9]{4}-[0-9]{2}$'`),
    check('rep_ai_usages_actions_chk', sql`${t.actions} >= 0`),
  ]
);

// ---------------------------------------------------------------------------------------------
// rep_app_signups (models/RepAppSignup.ts)
// fields is read whole -> jsonb.
// ---------------------------------------------------------------------------------------------

export type RepAppSignupFields = {
  firstName: string;
  lastName: string;
  company: string;
  territory?: string;
  title?: string;
};

export const repAppSignups = pgTable(
  'rep_app_signups',
  {
    id: idPk(),
    email: text('email').notNull(),
    tokenHash: text('token_hash').notNull(),
    fields: jsonb('fields').$type<RepAppSignupFields>().notNull(),
    phoneE164: text('phone_e164').notNull(),
    emailCodeHash: text('email_code_hash').notNull(), // select:false in Mongoose
    emailCodeExpiresAt: timestamp('email_code_expires_at', { withTimezone: true }).notNull(),
    emailCodeAttempts: integer('email_code_attempts').notNull().default(0),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
    decoy: boolean('decoy'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('rep_app_signups_email_uq').on(t.email),
    uniqueIndex('rep_app_signups_token_hash_uq').on(t.tokenHash),
    // TTL: delete where expires_at < now()   (Mongo expireAfterSeconds: 0)
  ]
);

// ---------------------------------------------------------------------------------------------
// rep_access_requests (models/RepAccessRequest.ts)
// ---------------------------------------------------------------------------------------------

export const REP_ACCESS_STATUSES = ['pending', 'approved', 'declined', 'cancelled'] as const;

export const repAccessRequests = pgTable(
  'rep_access_requests',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    medicalRepresentativeId: idRef('medical_representative_id')
      .notNull()
      .references(() => medicalRepresentatives.id),
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id),
    repName: text('rep_name').notNull(),
    repCompany: text('rep_company'),
    message: text('message'),
    status: text('status', { enum: REP_ACCESS_STATUSES }).notNull().default('pending'),
    clinicNote: text('clinic_note'),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
    respondedBy: idRef('responded_by').references(() => users.id),
    ...timestamps,
  },
  (t) => [
    // One open request per rep and clinic (Mongo: uniq_pending_rep_access).
    uniqueIndex('rep_access_requests_pending_uq')
      .on(t.tenantId, t.medicalRepresentativeId)
      .where(sql`${t.status} = 'pending'`),
    index('rep_access_requests_tenant_status_created_at_idx').on(t.tenantId, t.status, t.createdAt.desc()),
    index('rep_access_requests_user_status_idx').on(t.userId, t.status),
    index('rep_access_requests_rep_idx').on(t.medicalRepresentativeId),
    check('rep_access_requests_status_chk', sql`${t.status} in ('pending', 'approved', 'declined', 'cancelled')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// rep_deliveries (models/RepDelivery.ts)
// lines[] is filtered on lines.productId (and indexed) -> child table rep_delivery_lines.
// ---------------------------------------------------------------------------------------------

export const REP_DELIVERY_KINDS = ['sample', 'delivery'] as const;
export const REP_DELIVERY_STATUSES = ['pending', 'received', 'rejected', 'cancelled'] as const;

export const repDeliveries = pgTable(
  'rep_deliveries',
  {
    id: idPk(),
    // The rep's tenant scope, as on their other records (usually none) -> nullable.
    tenantId: idRef('tenant_id').references(() => tenants.id),
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id),
    medicalRepresentativeId: idRef('medical_representative_id').references(() => medicalRepresentatives.id),
    repName: text('rep_name').notNull(),
    repCompany: text('rep_company'),
    clinicId: idRef('clinic_id')
      .notNull()
      .references(() => tenants.id),
    clinicName: text('clinic_name').notNull(),
    visitId: idRef('visit_id')
      .notNull()
      .references(() => medicalRepresentativeVisits.id),
    kind: text('kind', { enum: REP_DELIVERY_KINDS }).notNull(),
    note: text('note'),
    status: text('status', { enum: REP_DELIVERY_STATUSES }).notNull().default('pending'),
    clinicNote: text('clinic_note'),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
    respondedBy: idRef('responded_by').references(() => users.id),
    ...timestamps,
  },
  (t) => [
    index('rep_deliveries_user_created_at_idx').on(t.userId, t.createdAt.desc()),
    index('rep_deliveries_visit_idx').on(t.visitId),
    index('rep_deliveries_clinic_status_created_at_idx').on(t.clinicId, t.status, t.createdAt.desc()),
    check('rep_deliveries_kind_chk', sql`${t.kind} in ('sample', 'delivery')`),
    check('rep_deliveries_status_chk', sql`${t.status} in ('pending', 'received', 'rejected', 'cancelled')`),
  ]
);

/** rep_deliveries.lines[] */
export const repDeliveryLines = pgTable(
  'rep_delivery_lines',
  {
    id: idPk(),
    deliveryId: idRef('delivery_id')
      .notNull()
      .references(() => repDeliveries.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    productId: idRef('product_id').notNull().references((): AnyPgColumn => products.id),
    productName: text('product_name').notNull(),
    strength: text('strength'),
    quantity: integer('quantity').notNull(),
    unit: text('unit').notNull(),
    lotNumber: text('lot_number'),
    expiryDate: timestamp('expiry_date', { withTimezone: true }),
    packSize: jsonb('pack_size').$type<{ count?: number; unit?: string }>(),
    receivedQuantity: integer('received_quantity'),
    unitsPerPack: integer('units_per_pack'),
    stockQuantity: integer('stock_quantity'),
    inventoryItemId: idRef('inventory_item_id').references((): AnyPgColumn => inventoryItems.id),
  },
  (t) => [
    index('rep_delivery_lines_delivery_idx').on(t.deliveryId, t.position),
    // Mongo (userId, lines.productId): "where is this product"; joined back to rep_deliveries.user_id.
    index('rep_delivery_lines_product_idx').on(t.productId),
    check('rep_delivery_lines_quantity_chk', sql`${t.quantity} >= 1`),
    check('rep_delivery_lines_received_quantity_chk', sql`${t.receivedQuantity} >= 0`),
    check('rep_delivery_lines_units_per_pack_chk', sql`${t.unitsPerPack} >= 1`),
    check('rep_delivery_lines_stock_quantity_chk', sql`${t.stockQuantity} >= 0`),
  ]
);

// ---------------------------------------------------------------------------------------------
// rep_stock_links (models/RepStockLink.ts)
// ---------------------------------------------------------------------------------------------

export const repStockLinks = pgTable(
  'rep_stock_links',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    productId: idRef('product_id').notNull().references((): AnyPgColumn => products.id),
    deliveryUnit: text('delivery_unit').notNull(), // lowercased + trimmed app-side
    inventoryItemId: idRef('inventory_item_id').notNull().references((): AnyPgColumn => inventoryItems.id),
    unitsPerPack: integer('units_per_pack').notNull(),
    updatedBy: idRef('updated_by').references(() => users.id),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('rep_stock_links_tenant_product_unit_uq').on(t.tenantId, t.productId, t.deliveryUnit),
    check('rep_stock_links_units_per_pack_chk', sql`${t.unitsPerPack} >= 1`),
  ]
);
