import {
  conversationMembers,
  conversations,
  messageHiddenFor,
  messages,
  notificationPreferences,
  notifications,
  platformAnnouncements,
  platformAnnouncementTenants,
  pushSubscriptions,
  smsMessages,
  smsPreferences,
  smsUsage,
  supportBroadcasts,
  supportBroadcastTenants,
  supportRequestReplies,
  supportRequests,
} from '../../../lib/db/schema';
import {
  bool, date, docId, int, json, jsonOrNull, oid, oids, stamps, str, subId, type Out, type Transform,
} from '../lib';

/** Transforms for docs/postgres-migration/messaging.md. */

/** Unread counters have a `>= 0` check in Postgres; Mongo's $inc skipped `min: 0`. Clamp and say so. */
function unreadCount(v: unknown, where: string): number {
  const n = int(v) ?? 0;
  if (n < 0) {
    console.warn(`    clamped negative unread ${n} -> 0 (${where})`);
    return 0;
  }
  return n;
}

export const notificationTransform: Transform = {
  collection: 'notifications',
  tables: [notifications],
  map(d) {
    return [[notifications, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      userId: oid(d.user),
      type: str(d.type),
      priority: str(d.priority) ?? 'normal',
      title: str(d.title),
      message: str(d.message),
      relatedEntity: jsonOrNull(d.relatedEntity),
      actionUrl: str(d.actionUrl),
      read: bool(d.read) ?? false,
      readAt: date(d.readAt),
      sender: jsonOrNull(d.sender),
      metadata: jsonOrNull(d.metadata),
      expiresAt: date(d.expiresAt),
      ...stamps(d),
    }]];
  },
};

const QUIET_HOURS_DEFAULT = { enabled: false, start: '22:00', end: '07:00', timezone: 'Asia/Manila' };

export const notificationPreferenceTransform: Transform = {
  collection: 'notificationpreferences',
  tables: [notificationPreferences],
  map(d) {
    const qh = (json(d.quietHours) ?? {}) as Record<string, unknown>;
    return [[notificationPreferences, {
      id: docId(d),
      userId: oid(d.userId),
      pausedUntil: date(d.pausedUntil),
      // Mongoose fills subdocument defaults on read; old docs may hold a partial object.
      quietHours: { ...QUIET_HOURS_DEFAULT, ...qh },
      ...stamps(d),
    }]];
  },
};

export const smsMessageTransform: Transform = {
  collection: 'smsmessages',
  tables: [smsMessages],
  map(d) {
    return [[smsMessages, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      patientId: oid(d.patientId),
      template: str(d.template),
      category: str(d.category),
      phoneMasked: str(d.phoneMasked),
      segments: int(d.segments) ?? 1,
      sid: str(d.sid),
      status: str(d.status) ?? 'sent',
      errorCode: str(d.errorCode),
      createdAt: stamps(d).createdAt,
    }]];
  },
};

export const smsUsageTransform: Transform = {
  collection: 'smsusages',
  tables: [smsUsage],
  map(d) {
    return [[smsUsage, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      month: str(d.month),
      segments: int(d.segments) ?? 0,
    }]];
  },
};

export const smsPreferenceTransform: Transform = {
  collection: 'smspreferences',
  tables: [smsPreferences],
  map(d) {
    return [[smsPreferences, {
      id: docId(d),
      phoneE164: str(d.phoneE164),
      tenantId: oid(d.tenantId),
      optedOut: bool(d.optedOut) ?? false,
      promoOptIn: bool(d.promoOptIn) ?? false,
      source: str(d.source),
      updatedAt: stamps(d).updatedAt,
    }]];
  },
};

export const pushSubscriptionTransform: Transform = {
  collection: 'pushsubscriptions',
  tables: [pushSubscriptions],
  map(d) {
    return [[pushSubscriptions, {
      id: docId(d),
      tenantId: oid(d.tenantId),
      userId: oid(d.userId),
      endpoint: str(d.endpoint),
      keys: json(d.keys),
      userAgent: str(d.userAgent),
      ...stamps(d),
    }]];
  },
};

export const supportBroadcastTransform: Transform = {
  collection: 'supportbroadcasts',
  tables: [supportBroadcasts, supportBroadcastTenants],
  map(d) {
    const id = docId(d);
    const out: Out = [[supportBroadcasts, {
      id,
      body: str(d.body),
      audience: str(d.audience),
      sentByEmail: str(d.sentByEmail),
      clinics: int(d.clinics) ?? 0,
      recipients: int(d.recipients) ?? 0,
      createdAt: stamps(d).createdAt,
    }]];
    for (const tenantId of oids(d.tenantIds)) out.push([supportBroadcastTenants, { supportBroadcastId: id, tenantId }]);
    return out;
  },
};

export const conversationTransform: Transform = {
  collection: 'conversations',
  tables: [conversations, conversationMembers],
  map(d) {
    const id = docId(d);
    const last = d.lastMessage ?? {};
    // Early support threads have memberKey 'support:<user>' but no kind/support fields, so the
    // Mongo inbox (kind: 'support') never showed them. Repair them here.
    const legacySupport = !d.kind && String(d.memberKey ?? '').startsWith('support:');
    const support = d.support ?? (legacySupport ? { unread: 0 } : null);
    const out: Out = [[conversations, {
      id,
      tenantId: oid(d.tenantId),
      kind: legacySupport ? 'support' : str(d.kind),
      memberKey: str(d.memberKey),
      supportUnread: support ? unreadCount(support.unread, `conversation ${id} support.unread`) : null,
      supportLastReadAt: date(support?.lastReadAt),
      lastMessageBody: str(last.body),
      lastMessageSenderId: oid(last.sender),
      lastMessageCreatedAt: date(last.createdAt),
      lastMessageAt: date(d.lastMessageAt),
      ...stamps(d),
    }]];
    // Members had _id: false -> composite PK (conversation_id, user_id); a duplicate user is
    // left in so Postgres rejects it and the copy reports it.
    (Array.isArray(d.members) ? d.members : []).forEach((m: any, position: number) => {
      out.push([conversationMembers, {
        conversationId: id,
        userId: oid(m?.user),
        position,
        unread: unreadCount(m?.unread, `conversation ${id} members[${position}]`),
        lastReadAt: date(m?.lastReadAt),
        clearedAt: date(m?.clearedAt),
        hidden: bool(m?.hidden) ?? false,
      }]);
    });
    return out;
  },
};

export const messageTransform: Transform = {
  collection: 'messages',
  tables: [messages, messageHiddenFor],
  map(d) {
    const id = docId(d);
    const out: Out = [[messages, {
      id,
      tenantId: oid(d.tenantId),
      conversationId: oid(d.conversation),
      senderId: oid(d.sender),
      fromSupport: bool(d.fromSupport),
      supportAgentEmail: str(d.supportAgentEmail),
      broadcastId: oid(d.broadcastId),
      body: str(d.body),
      editedAt: date(d.editedAt),
      deletedAt: date(d.deletedAt),
      ...stamps(d),
    }]];
    for (const userId of oids(d.hiddenFor)) out.push([messageHiddenFor, { messageId: id, userId }]);
    return out;
  },
};

export const supportRequestTransform: Transform = {
  collection: 'supportrequests',
  tables: [supportRequests, supportRequestReplies],
  map(d) {
    const id = docId(d);
    const created = stamps(d);
    const out: Out = [[supportRequests, {
      id,
      tenantId: oid(d.tenantId),
      userId: oid(d.userId),
      email: str(d.email),
      phone: str(d.phone),
      patientId: oid(d.patientId),
      kind: str(d.kind),
      subject: str(d.subject),
      category: str(d.category) ?? 'general',
      message: str(d.message),
      status: str(d.status) ?? 'open',
      source: str(d.source),
      lastActivityAt: date(d.lastActivityAt),
      lastReplyBy: str(d.lastReplyBy),
      ...created,
    }]];
    (Array.isArray(d.replies) ? d.replies : []).forEach((r: any, position: number) => {
      out.push([supportRequestReplies, {
        id: oid(r?._id) ?? subId(id, 'replies', position),
        supportRequestId: id,
        position,
        authorType: str(r?.authorType),
        authorEmail: str(r?.authorEmail),
        message: str(r?.message),
        createdAt: date(r?.createdAt) ?? created.createdAt,
      }]);
    });
    return out;
  },
};

export const platformAnnouncementTransform: Transform = {
  collection: 'platformannouncements',
  tables: [platformAnnouncements, platformAnnouncementTenants],
  map(d) {
    const id = docId(d);
    const out: Out = [[platformAnnouncements, {
      id,
      title: str(d.title),
      message: str(d.message),
      priority: str(d.priority) ?? 'normal',
      audience: str(d.audience),
      actionUrl: str(d.actionUrl),
      sentByEmail: str(d.sentByEmail),
      clinics: int(d.clinics) ?? 0,
      recipients: int(d.recipients) ?? 0,
      createdAt: stamps(d).createdAt,
    }]];
    for (const tenantId of oids(d.tenantIds)) {
      out.push([platformAnnouncementTenants, { platformAnnouncementId: id, tenantId }]);
    }
    return out;
  },
};

export const messagingTransforms: Transform[] = [
  notificationTransform,
  notificationPreferenceTransform,
  smsMessageTransform,
  smsUsageTransform,
  smsPreferenceTransform,
  pushSubscriptionTransform,
  supportBroadcastTransform,
  conversationTransform,
  messageTransform,
  supportRequestTransform,
  platformAnnouncementTransform,
];
