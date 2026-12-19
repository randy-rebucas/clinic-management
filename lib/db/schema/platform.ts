import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { idPk, idRef } from '../ids';
import { timestamps } from './core';
import { tenants, users } from './tenancy';

/**
 * Platform / auth domain: platform settings, single-use nonces, idempotency keys, refresh tokens,
 * OTP challenges, audit log + archives, backups, outgoing webhooks.
 * Notes: docs/postgres-migration/platform.md
 */

// ---------------------------------------------------------------------------------------------
// platform_settings (models/PlatformSetting.ts) — one row per console section.
// ---------------------------------------------------------------------------------------------

export const PLATFORM_SETTING_KEYS = ['billing-issuer', 'paymongo', 'pricing', 'fees', 'sponsorship'] as const;

export const platformSettings = pgTable(
  'platform_settings',
  {
    id: idPk(),
    key: text('key', { enum: PLATFORM_SETTING_KEYS }).notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    secrets: jsonb('secrets').$type<Record<string, string>>(), // select:false: encrypted values, never returned by default
    updatedBy: text('updated_by'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('platform_settings_key_uq').on(t.key),
    check(
      'platform_settings_key_chk',
      sql`${t.key} in ('billing-issuer', 'paymongo', 'pricing', 'fees', 'sponsorship')`
    ),
  ]
);

// ---------------------------------------------------------------------------------------------
// platform_nonces (models/PlatformNonce.ts) — no timestamps. Consuming a token = inserting its
// jti; the unique index makes the second use fail.
// ---------------------------------------------------------------------------------------------

export const platformNonces = pgTable(
  'platform_nonces',
  {
    id: idPk(),
    jti: text('jti').notNull(),
    purpose: text('purpose', { enum: ['platform-login', 'view-as'] }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('platform_nonces_jti_uq').on(t.jti),
    // TTL: delete where expires_at < now()
    check('platform_nonces_purpose_chk', sql`${t.purpose} in ('platform-login', 'view-as')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// idempotency_keys (models/IdempotencyKey.ts) — createdAt only (no updatedAt).
// ---------------------------------------------------------------------------------------------

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: idPk(),
    // No FK: Mongo had no ref, and the row expires by itself (rep user id in practice).
    userId: idRef('user_id').notNull(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    state: text('state', { enum: ['pending', 'done'] }).notNull(),
    statusCode: integer('status_code'),
    response: jsonb('response').$type<unknown>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    // Claiming a key is an insert: the unique index makes a second claim fail.
    uniqueIndex('idempotency_keys_user_scope_key_uq').on(t.userId, t.scope, t.key),
    // TTL: delete where expires_at < now()
    check('idempotency_keys_state_chk', sql`${t.state} in ('pending', 'done')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// refresh_tokens (models/RefreshToken.ts) — mobile refresh tokens (SHA-256 only).
// subject_id is polymorphic (patient or user, by subject_type) -> no FK. The scope_* ids had no
// ref in Mongo and the rows expire -> no FK either.
// ---------------------------------------------------------------------------------------------

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: idPk(),
    tokenHash: text('token_hash').notNull(),
    family: text('family').notNull(),
    subjectType: text('subject_type', { enum: ['patient', 'user'] }).notNull(),
    subjectId: idRef('subject_id').notNull(), // polymorphic: patients.id or users.id
    sessionVersion: integer('session_version').default(0),
    scopeTenantId: idRef('scope_tenant_id'), // no FK (see above)
    scopeAccountId: idRef('scope_account_id'), // no FK (see above); emcr_accounts.id
    scopeRel: text('scope_rel', { enum: ['guardian'] }),
    scopeAccountVersion: integer('scope_account_version'),
    scopePasswordChange: boolean('scope_password_change'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('refresh_tokens_token_hash_uq').on(t.tokenHash),
    index('refresh_tokens_family_idx').on(t.family),
    index('refresh_tokens_subject_idx').on(t.subjectId),
    // TTL: delete where expires_at < now()
    check('refresh_tokens_subject_type_chk', sql`${t.subjectType} in ('patient', 'user')`),
    check('refresh_tokens_scope_rel_chk', sql`${t.scopeRel} in ('guardian')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// otp_challenges (models/OtpChallenge.ts) — one live code per (scope, phone).
// patient_id / tenant_id had no ref on purpose (row expires; patient erasure has nothing to follow).
// ---------------------------------------------------------------------------------------------

export const OTP_SCOPES = ['patient', 'emcr', 'public', 'medrep-signup', 'medrep-login'] as const;

export const otpChallenges = pgTable(
  'otp_challenges',
  {
    id: idPk(),
    scope: text('scope', { enum: OTP_SCOPES }).notNull(),
    phoneE164: text('phone_e164').notNull(),
    purpose: text('purpose'),
    patientId: idRef('patient_id'), // no FK on purpose (see above)
    tenantId: idRef('tenant_id'), // no FK on purpose (see above)
    provider: text('provider', { enum: ['local', 'verify'] }).notNull(),
    codeHash: text('code_hash'), // select:false: bcrypt hash, local provider only
    attempts: integer('attempts').default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('otp_challenges_scope_phone_uq').on(t.scope, t.phoneE164),
    index('otp_challenges_patient_idx').on(t.patientId).where(sql`${t.patientId} is not null`),
    // TTL: delete where expires_at < now()
    check(
      'otp_challenges_scope_chk',
      sql`${t.scope} in ('patient', 'emcr', 'public', 'medrep-signup', 'medrep-login')`
    ),
    check('otp_challenges_provider_chk', sql`${t.provider} in ('local', 'verify')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// audit_logs (models/AuditLog.ts) — high volume; indexes kept exactly as declared, no extras.
// No createdAt/updatedAt: `timestamp` is the event time. changes[] is read whole -> jsonb.
// user_id and data_subject have no FK on purpose: the trail must outlive deleted users and
// erased patients (users and patients are hard-deleted; see notes).
// ---------------------------------------------------------------------------------------------

export const AUDIT_ACTIONS = [
  'create',
  'read',
  'update',
  'delete',
  'login',
  'logout',
  'export',
  'print',
  'download',
  'view',
  'access_denied',
  'password_change',
  'permission_change',
  'backup',
  'restore',
  'data_export',
  'data_deletion',
] as const;

export const AUDIT_RESOURCES = [
  'patient',
  'visit',
  'appointment',
  'prescription',
  'lab_result',
  'invoice',
  'document',
  'user',
  'doctor',
  'room',
  'service',
  'notification',
  'referral',
  'membership',
  'staff',
  'medicine',
  'settings',
  'system',
  'hmo',
  'hmo_claim',
  'philhealth',
  'clinical_template',
  'message',
  'report',
  'inventory',
] as const;

export type AuditChange = { field: string; oldValue?: unknown; newValue?: unknown };

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: idPk(),
    // Nullable: platform entries (e.g. sign-ins with an unknown email) belong to no clinic.
    tenantId: idRef('tenant_id').references(() => tenants.id),
    userId: idRef('user_id'), // no FK on purpose (see above); null for unknown-email sign-ins
    userEmail: text('user_email'),
    userRole: text('user_role'),
    action: text('action', { enum: AUDIT_ACTIONS }).notNull(),
    resource: text('resource', { enum: AUDIT_RESOURCES }).notNull(),
    resourceId: idRef('resource_id'), // polymorphic by `resource` -> no FK
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    requestMethod: text('request_method'),
    requestPath: text('request_path'),
    changes: jsonb('changes').$type<AuditChange[]>(),
    description: text('description'),
    metadata: jsonb('metadata').$type<Record<string, any>>(),
    success: boolean('success').notNull().default(true),
    errorMessage: text('error_message'),
    isSensitive: boolean('is_sensitive').default(false),
    dataSubject: idRef('data_subject'), // patients.id; no FK on purpose (see above)
    timestamp: timestamp('timestamp', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('audit_logs_user_timestamp_idx').on(t.userId, t.timestamp.desc()),
    index('audit_logs_tenant_resource_timestamp_idx').on(t.tenantId, t.resource, t.resourceId, t.timestamp.desc()),
    index('audit_logs_tenant_action_timestamp_idx').on(t.tenantId, t.action, t.timestamp.desc()),
    index('audit_logs_tenant_data_subject_timestamp_idx').on(t.tenantId, t.dataSubject, t.timestamp.desc()),
    index('audit_logs_tenant_timestamp_idx').on(t.tenantId, t.timestamp.desc()),
    // No TTL: old entries move to archive files (lib/audit-archive.ts -> audit_log_archives).
    check(
      'audit_logs_action_chk',
      sql`${t.action} in ('create', 'read', 'update', 'delete', 'login', 'logout', 'export', 'print', 'download', 'view', 'access_denied', 'password_change', 'permission_change', 'backup', 'restore', 'data_export', 'data_deletion')`
    ),
    check(
      'audit_logs_resource_chk',
      sql`${t.resource} in ('patient', 'visit', 'appointment', 'prescription', 'lab_result', 'invoice', 'document', 'user', 'doctor', 'room', 'service', 'notification', 'referral', 'membership', 'staff', 'medicine', 'settings', 'system', 'hmo', 'hmo_claim', 'philhealth', 'clinical_template', 'message', 'report', 'inventory')`
    ),
  ]
);

// ---------------------------------------------------------------------------------------------
// audit_log_archives (models/AuditLogArchive.ts) — createdAt only.
// ---------------------------------------------------------------------------------------------

export const auditLogArchives = pgTable(
  'audit_log_archives',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // nullable: platform entries
    month: text('month').notNull(), // "YYYY-MM" (UTC)
    pathname: text('pathname').notNull(),
    url: text('url').notNull(),
    entries: integer('entries').notNull(),
    bytes: integer('bytes').notNull(),
    sha256: text('sha256').notNull(),
    firstAt: timestamp('first_at', { withTimezone: true }).notNull(),
    lastAt: timestamp('last_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_log_archives_tenant_month_idx').on(t.tenantId, t.month.desc())]
);

// ---------------------------------------------------------------------------------------------
// backup_records (models/BackupRecord.ts) — `data` is the whole backup payload -> jsonb (TOASTed).
// ---------------------------------------------------------------------------------------------

export const backupRecords = pgTable(
  'backup_records',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // nullable: optional in Mongoose
    createdBy: idRef('created_by')
      .notNull()
      .references(() => users.id),
    createdByEmail: text('created_by_email'),
    label: text('label'),
    status: text('status', { enum: ['pending', 'completed', 'failed', 'restoring'] }).default('pending'),
    collections: text('collections').array(),
    totalDocuments: integer('total_documents').default(0),
    counts: jsonb('counts').$type<Record<string, number>>(),
    sizeBytes: integer('size_bytes').default(0),
    version: text('version').default('1.0'),
    data: jsonb('data').$type<Record<string, unknown[]>>().notNull(),
    errorMessage: text('error_message'),
    restoredAt: timestamp('restored_at', { withTimezone: true }),
    restoredBy: idRef('restored_by').references(() => users.id),
    ...timestamps,
  },
  (t) => [
    index('backup_records_status_idx').on(t.status),
    index('backup_records_tenant_created_idx').on(t.tenantId, t.createdAt.desc()),
    check('backup_records_status_chk', sql`${t.status} in ('pending', 'completed', 'failed', 'restoring')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// webhook_endpoints (models/WebhookEndpoint.ts)
// ---------------------------------------------------------------------------------------------

export const WEBHOOK_EVENTS = [
  'patient.created',
  'appointment.created',
  'appointment.status_changed',
  'invoice.paid',
] as const;

export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    url: text('url').notNull(),
    description: text('description'),
    events: text('events').array().notNull().default(sql`'{}'::text[]`),
    secretEnc: text('secret_enc').notNull(), // select:false: encrypted signing secret
    enabled: boolean('enabled').default(true),
    consecutiveFailures: integer('consecutive_failures').default(0),
    disabledReason: text('disabled_reason'),
    createdBy: idRef('created_by').references(() => users.id),
    createdByEmail: text('created_by_email'),
    ...timestamps,
  },
  (t) => [
    // Mongo multikey { tenantId, enabled, events }: lookups are `events @> array[$event]` on a
    // clinic's few endpoints, so (tenant_id, enabled) is enough.
    index('webhook_endpoints_tenant_enabled_idx').on(t.tenantId, t.enabled),
    check(
      'webhook_endpoints_events_chk',
      sql`${t.events} <@ array['patient.created', 'appointment.created', 'appointment.status_changed', 'invoice.paid']::text[]`
    ),
  ]
);

// ---------------------------------------------------------------------------------------------
// webhook_deliveries (models/WebhookDelivery.ts) — kept 30 days.
// ---------------------------------------------------------------------------------------------

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    // cascade: deleting an endpoint used to leave its deliveries orphaned until the TTL; see notes.
    endpointId: idRef('endpoint_id')
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: 'cascade' }),
    eventId: text('event_id').notNull(),
    event: text('event').notNull(),
    body: text('body').notNull(), // exact bytes signed and (re)sent: keep text, not jsonb
    status: text('status', { enum: ['pending', 'succeeded', 'failed'] }).default('pending'),
    attempts: integer('attempts').default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    responseStatus: integer('response_status'),
    error: text('error'),
    ...timestamps,
  },
  (t) => [
    index('webhook_deliveries_status_next_attempt_idx').on(t.status, t.nextAttemptAt),
    index('webhook_deliveries_tenant_endpoint_created_idx').on(t.tenantId, t.endpointId, t.createdAt.desc()),
    // TTL: delete where created_at < now() - interval '30 days'
    check('webhook_deliveries_status_chk', sql`${t.status} in ('pending', 'succeeded', 'failed')`),
  ]
);
