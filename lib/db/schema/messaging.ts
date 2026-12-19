import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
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
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { patients } from './patients';

/**
 * Messaging domain: notifications, push/SMS, staff chat (conversations + messages), support
 * requests and the platform's broadcast/announcement records.
 * Notes: docs/postgres-migration/messaging.md
 */

// ---------------------------------------------------------------------------------------------
// notifications (models/Notification.ts)
// relatedEntity, sender and metadata are read whole -> jsonb. metadata.announcementId is
// counted by the console Notify page -> expression index (Mongo had a partial index on it).
// ---------------------------------------------------------------------------------------------

export const NOTIFICATION_TYPES = [
  'appointment',
  'visit',
  'prescription',
  'lab_result',
  'invoice',
  'reminder',
  'system',
  'broadcast',
  'visit_followup_reminder',
  'membership_expiry_reminder',
  'referral_followup_reminder',
  'referral_escalation',
  'patient_reengagement',
  'message',
  'announcement',
  'support',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
export type NotificationPriority = 'low' | 'normal' | 'high' | 'urgent';
export type NotificationSenderKind = 'system' | 'staff' | 'platform' | 'support';

export type NotificationRelatedEntity = {
  type?: 'appointment' | 'visit' | 'prescription' | 'lab_result' | 'invoice' | 'patient';
  id?: string;
};

export type NotificationSender = {
  kind?: NotificationSenderKind;
  userId?: string;
  name?: string;
};

export const notifications = pgTable(
  'notifications',
  {
    id: idPk(),
    // Nullable: the Mongoose field was optional (platform/system notifications may carry none).
    tenantId: idRef('tenant_id').references(() => tenants.id),
    // A user's own inbox goes with them (0001): it would otherwise block deleting the user.
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }), // Mongoose field: user
    type: text('type', { enum: NOTIFICATION_TYPES }).notNull(),
    priority: text('priority', { enum: ['low', 'normal', 'high', 'urgent'] }).default('normal'),
    title: text('title').notNull(),
    message: text('message').notNull(),
    relatedEntity: jsonb('related_entity').$type<NotificationRelatedEntity>(),
    actionUrl: text('action_url'),
    read: boolean('read').default(false),
    readAt: timestamp('read_at', { withTimezone: true }),
    sender: jsonb('sender').$type<NotificationSender>(),
    metadata: jsonb('metadata').$type<Record<string, any>>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('notifications_user_idx').on(t.userId),
    index('notifications_type_idx').on(t.type),
    index('notifications_priority_idx').on(t.priority),
    index('notifications_read_idx').on(t.read),
    index('notifications_tenant_user_read_created_idx').on(t.tenantId, t.userId, t.read, t.createdAt.desc()),
    index('notifications_tenant_user_type_read_idx').on(t.tenantId, t.userId, t.type, t.read),
    // TTL: delete where expires_at < now()  (Mongo: expireAfterSeconds 0 on expiresAt; reads also filter on it)
    index('notifications_announcement_reads_idx')
      .on(sql`(${t.metadata}->>'announcementId')`, t.read)
      .where(sql`${t.metadata} ? 'announcementId'`),
    check(
      'notifications_type_chk',
      sql`${t.type} in ('appointment', 'visit', 'prescription', 'lab_result', 'invoice', 'reminder', 'system', 'broadcast', 'visit_followup_reminder', 'membership_expiry_reminder', 'referral_followup_reminder', 'referral_escalation', 'patient_reengagement', 'message', 'announcement', 'support')`
    ),
    check('notifications_priority_chk', sql`${t.priority} in ('low', 'normal', 'high', 'urgent')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// notification_preferences (models/NotificationPreference.ts)
// quietHours is read whole by lib/notification-policy.ts -> jsonb.
// ---------------------------------------------------------------------------------------------

export type QuietHours = { enabled: boolean; start: string; end: string; timezone: string };

export const notificationPreferences = pgTable(
  'notification_preferences',
  {
    id: idPk(),
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    pausedUntil: timestamp('paused_until', { withTimezone: true }),
    quietHours: jsonb('quiet_hours')
      .$type<QuietHours>()
      .default({ enabled: false, start: '22:00', end: '07:00', timezone: 'Asia/Manila' }),
    ...timestamps,
  },
  (t) => [uniqueIndex('notification_preferences_user_uq').on(t.userId)]
);

// ---------------------------------------------------------------------------------------------
// sms_messages (models/SmsMessage.ts) — createdAt only, no updatedAt.
// ---------------------------------------------------------------------------------------------

export const smsMessages = pgTable(
  'sms_messages',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // nullable: auth texts (OTP) may have no clinic
    patientId: idRef('patient_id').references((): AnyPgColumn => patients.id, { onDelete: 'set null' }),
    template: text('template').notNull(),
    category: text('category', { enum: ['auth', 'transactional', 'promotional'] }).notNull(),
    phoneMasked: text('phone_masked').notNull(),
    segments: integer('segments').default(1),
    sid: text('sid'),
    status: text('status', { enum: ['sent', 'failed', 'undelivered'] }).default('sent'),
    errorCode: text('error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('sms_messages_tenant_status_created_idx').on(t.tenantId, t.status, t.createdAt.desc()),
    index('sms_messages_patient_idx').on(t.patientId).where(sql`${t.patientId} is not null`),
    // TTL: delete where created_at < now() - interval '60 days'
    check('sms_messages_category_chk', sql`${t.category} in ('auth', 'transactional', 'promotional')`),
    check('sms_messages_status_chk', sql`${t.status} in ('sent', 'failed', 'undelivered')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// sms_usage (models/SmsUsage.ts) — no timestamps. The unique (tenant, month) is what makes
// reserveSmsQuota hold; port it as INSERT ... ON CONFLICT DO UPDATE.
// ---------------------------------------------------------------------------------------------

export const smsUsage = pgTable(
  'sms_usage',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    month: text('month').notNull(), // "YYYY-MM", clinic-local
    segments: integer('segments').default(0),
  },
  (t) => [uniqueIndex('sms_usage_tenant_month_uq').on(t.tenantId, t.month)]
);

// ---------------------------------------------------------------------------------------------
// sms_preferences (models/SmsPreference.ts) — updatedAt only. tenant_id null = every clinic;
// (phone, null) must stay unique as in Mongo -> NULLS NOT DISTINCT.
// ---------------------------------------------------------------------------------------------

export const smsPreferences = pgTable(
  'sms_preferences',
  {
    id: idPk(),
    phoneE164: text('phone_e164').notNull(),
    tenantId: idRef('tenant_id').references(() => tenants.id),
    optedOut: boolean('opted_out').default(false),
    promoOptIn: boolean('promo_opt_in').default(false),
    source: text('source', { enum: ['link', 'staff', 'app', 'reply', 'booking', 'registration'] }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    unique('sms_preferences_phone_tenant_uq').on(t.phoneE164, t.tenantId).nullsNotDistinct(),
    index('sms_preferences_tenant_idx').on(t.tenantId),
    check(
      'sms_preferences_source_chk',
      sql`${t.source} in ('link', 'staff', 'app', 'reply', 'booking', 'registration')`
    ),
  ]
);

// ---------------------------------------------------------------------------------------------
// push_subscriptions (models/PushSubscription.ts) — keys {p256dh, auth} read whole -> jsonb.
// ---------------------------------------------------------------------------------------------

export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // nullable: optional in Mongoose
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    keys: jsonb('keys').$type<{ p256dh: string; auth: string }>().notNull(),
    userAgent: text('user_agent'),
    ...timestamps,
  },
  (t) => [
    index('push_subscriptions_user_idx').on(t.userId),
    uniqueIndex('push_subscriptions_endpoint_uq').on(t.endpoint),
    index('push_subscriptions_tenant_user_idx').on(t.tenantId, t.userId),
  ]
);

// ---------------------------------------------------------------------------------------------
// support_broadcasts (models/SupportBroadcast.ts) — createdAt only. tenantIds[] -> join table.
// Declared before messages, which reference it.
// ---------------------------------------------------------------------------------------------

export const supportBroadcasts = pgTable(
  'support_broadcasts',
  {
    id: idPk(),
    body: text('body').notNull(),
    audience: text('audience', { enum: ['admins', 'all-staff'] }).notNull(),
    sentByEmail: text('sent_by_email').notNull(),
    clinics: integer('clinics').default(0),
    recipients: integer('recipients').default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('support_broadcasts_created_at_idx').on(t.createdAt.desc()),
    check('support_broadcasts_audience_chk', sql`${t.audience} in ('admins', 'all-staff')`),
  ]
);

/** support_broadcasts.tenantIds[] (empty = every active clinic). */
export const supportBroadcastTenants = pgTable(
  'support_broadcast_tenants',
  {
    supportBroadcastId: idRef('support_broadcast_id')
      .notNull()
      .references(() => supportBroadcasts.id, { onDelete: 'cascade' }),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.supportBroadcastId, t.tenantId] }),
    index('support_broadcast_tenants_tenant_idx').on(t.tenantId),
  ]
);

// ---------------------------------------------------------------------------------------------
// conversations (models/Conversation.ts)
// members[] is updated by position (members.$ / $[self] / $[other]), filtered ($elemMatch,
// 'members.user') and summed -> child table conversation_members.
// support.{unread,lastReadAt} and lastMessage.{createdAt,sender} are queried -> flattened.
// ---------------------------------------------------------------------------------------------

export const conversations = pgTable(
  'conversations',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    // null = direct (Mongoose default: undefined)
    kind: text('kind', { enum: ['direct', 'support'] }),
    memberKey: text('member_key').notNull(),
    // support (support threads only; null on direct conversations)
    supportUnread: integer('support_unread'),
    supportLastReadAt: timestamp('support_last_read_at', { withTimezone: true }),
    // lastMessage
    lastMessageBody: text('last_message_body'),
    lastMessageSenderId: idRef('last_message_sender_id').references(() => users.id), // null = from support team
    lastMessageCreatedAt: timestamp('last_message_created_at', { withTimezone: true }),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('conversations_tenant_member_key_uq').on(t.tenantId, t.memberKey),
    // Mongo { tenantId, 'members.user', lastMessageAt } is served by conversation_members_user_idx + this.
    index('conversations_tenant_last_message_at_idx').on(t.tenantId, t.lastMessageAt.desc()),
    // The platform's cross-clinic support inbox.
    index('conversations_support_last_message_at_idx')
      .on(t.lastMessageAt.desc())
      .where(sql`${t.kind} = 'support'`),
    check('conversations_kind_chk', sql`${t.kind} in ('direct', 'support')`),
    check('conversations_support_unread_chk', sql`${t.supportUnread} >= 0`),
  ]
);

/** conversations.members[]. Order matters: members[0] is the staff side of a support thread. */
export const conversationMembers = pgTable(
  'conversation_members',
  {
    conversationId: idRef('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id), // Mongoose field: user
    position: integer('position').notNull(),
    unread: integer('unread').notNull().default(0),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }),
    clearedAt: timestamp('cleared_at', { withTimezone: true }),
    hidden: boolean('hidden').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.userId] }),
    index('conversation_members_user_idx').on(t.userId, t.conversationId),
    check('conversation_members_unread_chk', sql`${t.unread} >= 0`),
  ]
);

// ---------------------------------------------------------------------------------------------
// messages (models/Message.ts)
// hiddenFor[] is $addToSet-ed and filtered ($ne) -> join table message_hidden_for.
// ---------------------------------------------------------------------------------------------

export const messages = pgTable(
  'messages',
  {
    id: idPk(),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id),
    conversationId: idRef('conversation_id')
      .notNull()
      .references(() => conversations.id), // Mongoose field: conversation
    senderId: idRef('sender_id').references(() => users.id), // Mongoose field: sender; null when fromSupport
    fromSupport: boolean('from_support'), // Mongoose default: undefined
    supportAgentEmail: text('support_agent_email'),
    broadcastId: idRef('broadcast_id').references(() => supportBroadcasts.id),
    body: text('body').notNull(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('messages_tenant_conversation_created_idx').on(
      t.tenantId,
      t.conversationId,
      t.createdAt.desc(),
      t.id.desc()
    ),
    // Polling for new, edited and deleted messages
    index('messages_tenant_conversation_updated_idx').on(t.tenantId, t.conversationId, t.updatedAt),
    index('messages_broadcast_idx').on(t.broadcastId).where(sql`${t.broadcastId} is not null`),
    // Mongoose conditional required: a sender unless fromSupport.
    check('messages_sender_chk', sql`${t.senderId} is not null or ${t.fromSupport} is true`),
  ]
);

/** messages.hiddenFor[]: members who deleted the message for themselves only. */
export const messageHiddenFor = pgTable(
  'message_hidden_for',
  {
    messageId: idRef('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    userId: idRef('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.userId] }), index('message_hidden_for_user_idx').on(t.userId)]
);

// ---------------------------------------------------------------------------------------------
// support_requests (models/SupportRequest.ts)
// replies[] is $push-ed and counted -> child table support_request_replies (replies had _id).
// ---------------------------------------------------------------------------------------------

export const SUPPORT_CATEGORIES = ['general', 'technical', 'billing', 'account', 'onboarding', 'other'] as const;
export const SUPPORT_STATUSES = ['open', 'in-progress', 'resolved', 'closed'] as const;

export const supportRequests = pgTable(
  'support_requests',
  {
    id: idPk(),
    tenantId: idRef('tenant_id').references(() => tenants.id), // nullable: rep and patient requests have no clinic
    userId: idRef('user_id').references(() => users.id),
    email: text('email'), // required unless source = 'patient' (app-side; NOT NULL candidate via check)
    phone: text('phone'),
    // no FK on purpose: kept after patient erasure (lib/patient-erasure.ts PATIENT_REFS_KEPT)
    patientId: idRef('patient_id'),
    kind: text('kind', { enum: ['account-deletion'] }),
    subject: text('subject').notNull(),
    category: text('category', { enum: SUPPORT_CATEGORIES }).default('general'),
    message: text('message').notNull(),
    status: text('status', { enum: SUPPORT_STATUSES }).default('open'),
    source: text('source', { enum: ['clinic', 'medical-rep', 'patient'] }),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }),
    lastReplyBy: text('last_reply_by', { enum: ['platform', 'requester'] }),
    ...timestamps,
  },
  (t) => [
    index('support_requests_user_idx').on(t.userId),
    index('support_requests_email_idx').on(t.email),
    index('support_requests_category_idx').on(t.category),
    index('support_requests_status_last_activity_idx').on(t.status, t.lastActivityAt.desc()),
    index('support_requests_tenant_status_created_idx').on(t.tenantId, t.status, t.createdAt.desc()),
    index('support_requests_tenant_email_created_idx').on(t.tenantId, t.email, t.createdAt.desc()),
    index('support_requests_patient_kind_created_idx')
      .on(t.patientId, t.kind, t.createdAt.desc())
      .where(sql`${t.patientId} is not null`),
    check('support_requests_kind_chk', sql`${t.kind} in ('account-deletion')`),
    check(
      'support_requests_category_chk',
      sql`${t.category} in ('general', 'technical', 'billing', 'account', 'onboarding', 'other')`
    ),
    check('support_requests_status_chk', sql`${t.status} in ('open', 'in-progress', 'resolved', 'closed')`),
    check('support_requests_source_chk', sql`${t.source} in ('clinic', 'medical-rep', 'patient')`),
    check('support_requests_last_reply_by_chk', sql`${t.lastReplyBy} in ('platform', 'requester')`),
  ]
);

/** support_requests.replies[] */
export const supportRequestReplies = pgTable(
  'support_request_replies',
  {
    id: idPk(), // the reply's Mongo _id
    supportRequestId: idRef('support_request_id')
      .notNull()
      .references(() => supportRequests.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    authorType: text('author_type', { enum: ['platform', 'requester'] }).notNull(),
    authorEmail: text('author_email').notNull(),
    message: text('message').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('support_request_replies_request_idx').on(t.supportRequestId, t.position),
    check('support_request_replies_author_type_chk', sql`${t.authorType} in ('platform', 'requester')`),
  ]
);

// ---------------------------------------------------------------------------------------------
// platform_announcements (models/PlatformAnnouncement.ts) — createdAt only. tenantIds[] -> join table.
// ---------------------------------------------------------------------------------------------

export const platformAnnouncements = pgTable(
  'platform_announcements',
  {
    id: idPk(),
    title: text('title').notNull(),
    message: text('message').notNull(),
    priority: text('priority', { enum: ['normal', 'high', 'urgent'] }).default('normal'),
    audience: text('audience', { enum: ['admins', 'all-staff'] }).notNull(),
    actionUrl: text('action_url'),
    sentByEmail: text('sent_by_email').notNull(),
    clinics: integer('clinics').default(0),
    recipients: integer('recipients').default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('platform_announcements_created_at_idx').on(t.createdAt.desc()),
    check('platform_announcements_priority_chk', sql`${t.priority} in ('normal', 'high', 'urgent')`),
    check('platform_announcements_audience_chk', sql`${t.audience} in ('admins', 'all-staff')`),
  ]
);

/** platform_announcements.tenantIds[] (empty = every active clinic). */
export const platformAnnouncementTenants = pgTable(
  'platform_announcement_tenants',
  {
    platformAnnouncementId: idRef('platform_announcement_id')
      .notNull()
      .references(() => platformAnnouncements.id, { onDelete: 'cascade' }),
    tenantId: idRef('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.platformAnnouncementId, t.tenantId] }),
    index('platform_announcement_tenants_tenant_idx').on(t.tenantId),
  ]
);
