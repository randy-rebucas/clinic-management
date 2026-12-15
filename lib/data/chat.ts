import 'server-only';

import { and, asc, count, desc, eq, gt, gte, ilike, inArray, isNotNull, isNull, lt, ne, notExists, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { likeText } from '@/lib/db/search';
import {
  conversationMembers,
  conversations,
  messageHiddenFor,
  messages,
  roles,
  supportBroadcasts,
  supportBroadcastTenants,
  tenants,
  users,
} from '@/lib/db/schema';

/**
 * Staff chat and the support chat: `conversations` with their `conversation_members`, and
 * `messages` with `message_hidden_for`; plus the platform's `support_broadcasts`. Replaces
 * models/Conversation, Message and SupportBroadcast.
 *
 * Message and preview times are written from JS (millisecond precision) so that the preview can
 * be matched back to its message by `created_at`, as the Mongo code did.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);

/** Longest list preview kept on a conversation. */
export const PREVIEW_LENGTH = 280;

export function conversationMemberKey(a: string, b: string) {
  return [a, b].sort().join(':');
}

export function supportMemberKey(userId: string) {
  return `support:${userId}`;
}

export type ConversationRow = typeof conversations.$inferSelect;
export type MemberRow = typeof conversationMembers.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type ChatConversation = ConversationRow & { members: MemberRow[] };

async function withMembers(rows: ConversationRow[], db: DbOrTx): Promise<ChatConversation[]> {
  if (!rows.length) return [];
  const members = await db
    .select()
    .from(conversationMembers)
    .where(inArray(conversationMembers.conversationId, rows.map((r) => r.id)))
    .orderBy(asc(conversationMembers.position));
  const byConversation = new Map<string, MemberRow[]>();
  for (const m of members) byConversation.set(m.conversationId, [...(byConversation.get(m.conversationId) ?? []), m]);
  return rows.map((r) => ({ ...r, members: byConversation.get(r.id) ?? [] }));
}

const memberOf = (userId: string, extra?: SQL) =>
  inArray(
    conversations.id,
    getDb()
      .select({ id: conversationMembers.conversationId })
      .from(conversationMembers)
      .where(and(eq(conversationMembers.userId, userId), extra))
  );

// ---------------------------------------------------------------------------------------------
// Staff side: conversations
// ---------------------------------------------------------------------------------------------

/** The caller's conversations with something in them, not deleted by them, newest first. */
export async function listMyConversations(tenantId: string, userId: string, limit: number, db: DbOrTx = getDb()): Promise<ChatConversation[]> {
  const tid = hex(tenantId);
  const me = hex(userId);
  if (!tid || !me) return [];
  const rows = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.tenantId, tid), isNotNull(conversations.lastMessageAt), memberOf(me, eq(conversationMembers.hidden, false))))
    .orderBy(desc(conversations.lastMessageAt))
    .limit(limit);
  return withMembers(rows, db);
}

/** Unread messages across the caller's conversations in this clinic. */
export async function myTotalUnread(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<number> {
  const tid = hex(tenantId);
  const me = hex(userId);
  if (!tid || !me) return 0;
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${conversationMembers.unread}), 0)::int` })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(and(eq(conversations.tenantId, tid), eq(conversationMembers.userId, me)));
  return row?.total ?? 0;
}

/** A conversation, only when the caller is one of its members. */
export async function findMemberConversation(tenantId: string, userId: string, conversationId: string, db: DbOrTx = getDb()): Promise<ChatConversation | null> {
  const tid = hex(tenantId);
  const me = hex(userId);
  const cid = hex(conversationId);
  if (!tid || !me || !cid) return null;
  const rows = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, cid), eq(conversations.tenantId, tid), memberOf(me)))
    .limit(1);
  const [conversation] = await withMembers(rows, db);
  return conversation ?? null;
}

/**
 * Find or create the conversation for `memberKey`. The row and its members are written in one
 * transaction; a racing start waits on the unique key and then reads the winner.
 */
async function ensureConversation(
  tenantId: string,
  memberKey: string,
  values: { kind?: 'support'; memberIds: string[] },
  db: DbOrTx
): Promise<{ conversation: ChatConversation; created: boolean }> {
  const created = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(conversations)
      .values({ id: newId(), tenantId, memberKey, kind: values.kind ?? null, supportUnread: values.kind === 'support' ? 0 : null })
      .onConflictDoNothing({ target: [conversations.tenantId, conversations.memberKey] })
      .returning({ id: conversations.id });
    if (!row) return false;
    await tx.insert(conversationMembers).values(values.memberIds.map((userId, position) => ({ conversationId: row.id, userId, position })));
    return true;
  });
  const rows = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.memberKey, memberKey)))
    .limit(1);
  const [conversation] = await withMembers(rows, db);
  if (!conversation) throw new Error('Conversation upsert returned nothing');
  return { conversation, created };
}

/** Find or start a direct conversation between two staff members. */
export function startDirectConversation(tenantId: string, meId: string, otherId: string, db: DbOrTx = getDb()) {
  return ensureConversation(tenantId, conversationMemberKey(meId, otherId), { memberIds: [meId, otherId] }, db);
}

/** The staff member's support thread, created on first use. */
export function ensureSupportThread(tenantId: string, userId: string, db: DbOrTx = getDb()) {
  return ensureConversation(tenantId, supportMemberKey(userId), { kind: 'support', memberIds: [userId] }, db);
}

async function updateOwnMembership(tenantId: string, userId: string, conversationId: string, set: Partial<MemberRow>, extra: SQL | undefined, db: DbOrTx) {
  const tid = hex(tenantId);
  const me = hex(userId);
  const cid = hex(conversationId);
  if (!tid || !me || !cid) return false;
  const done = await db
    .update(conversationMembers)
    .set(set)
    .where(
      and(
        eq(conversationMembers.conversationId, cid),
        eq(conversationMembers.userId, me),
        inArray(conversationMembers.conversationId, db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.id, cid), eq(conversations.tenantId, tid)))),
        extra
      )
    )
    .returning({ id: conversationMembers.conversationId });
  return done.length > 0;
}

/** Delete the conversation for the caller only: clear their history and drop it from their list. */
export function clearConversationForMe(tenantId: string, userId: string, conversationId: string, db: DbOrTx = getDb()) {
  const now = new Date();
  return updateOwnMembership(tenantId, userId, conversationId, { clearedAt: now, hidden: true, unread: 0, lastReadAt: now }, undefined, db);
}

export function markConversationRead(tenantId: string, userId: string, conversationId: string, db: DbOrTx = getDb()) {
  return updateOwnMembership(tenantId, userId, conversationId, { unread: 0, lastReadAt: new Date() }, undefined, db);
}

/** Mark unread as a reminder (at least one), unless the caller deleted the conversation. */
export function markConversationUnread(tenantId: string, userId: string, conversationId: string, db: DbOrTx = getDb()) {
  return updateOwnMembership(
    tenantId,
    userId,
    conversationId,
    { unread: sql`greatest(${conversationMembers.unread}, 1)` as unknown as number },
    eq(conversationMembers.hidden, false),
    db
  );
}

/** Names and role labels of clinic users, for the conversation list. */
export async function chatUsers(tenantId: string, ids: string[], db: DbOrTx = getDb()) {
  const tid = hex(tenantId);
  const wanted = [...new Set(ids.map(hex).filter((id): id is string => !!id))];
  if (!tid || !wanted.length) return [];
  return db
    .select({ id: users.id, name: users.name, roleName: roles.name, roleLabel: roles.displayName })
    .from(users)
    .leftJoin(roles, eq(roles.id, users.roleId))
    .where(and(inArray(users.id, wanted), eq(users.tenantId, tid)));
}

/** Active clinic users other than me that I can start a chat with, by name, optionally searched. */
export async function chatContacts(tenantId: string, meId: string, q: string, limit: number, db: DbOrTx = getDb()) {
  const tid = hex(tenantId);
  if (!tid) return [];
  const me = hex(meId);
  return db
    .select({ id: users.id, name: users.name, roleName: roles.name, roleLabel: roles.displayName })
    .from(users)
    .leftJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(users.tenantId, tid), eq(users.status, 'active'), me ? ne(users.id, me) : undefined, q ? ilike(users.name, likeText(q)) : undefined))
    .orderBy(asc(users.name))
    .limit(limit);
}

/** Whether this is an active user of the clinic. */
export async function isActiveClinicUser(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const tid = hex(tenantId);
  const id = hex(userId);
  if (!tid || !id) return false;
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, id), eq(users.tenantId, tid), eq(users.status, 'active')))
    .limit(1);
  return !!row;
}

/** A clinic user's name, or null. */
export async function clinicUserName(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<string | null> {
  const [row] = await chatUsers(tenantId, [userId], db);
  return row?.name ?? null;
}

// ---------------------------------------------------------------------------------------------
// Staff side: messages
// ---------------------------------------------------------------------------------------------

/** Messages the caller can see: not deleted for them, not before they cleared the conversation. */
function visibleTo(conversation: ChatConversation, userId: string): SQL {
  const clearedAt = conversation.members.find((m) => m.userId === userId)?.clearedAt;
  return and(
    eq(messages.tenantId, conversation.tenantId),
    eq(messages.conversationId, conversation.id),
    notExists(
      getDb()
        .select({ one: sql`1` })
        .from(messageHiddenFor)
        .where(and(eq(messageHiddenFor.messageId, messages.id), eq(messageHiddenFor.userId, userId)))
    ),
    clearedAt ? gt(messages.createdAt, clearedAt) : undefined
  )!;
}

/** Sent, edited or deleted at or after `after`, oldest change first (polling). */
export function visibleMessagesChangedSince(conversation: ChatConversation, userId: string, after: Date, limit: number, db: DbOrTx = getDb()) {
  return db
    .select()
    .from(messages)
    .where(and(visibleTo(conversation, userId), gte(messages.updatedAt, after)))
    .orderBy(asc(messages.updatedAt), asc(messages.id))
    .limit(limit);
}

/** The newest `limit` messages (sent before `before`, when given), newest first. */
export function visibleMessagesPage(conversation: ChatConversation, userId: string, before: Date | null, limit: number, db: DbOrTx = getDb()) {
  return db
    .select()
    .from(messages)
    .where(and(visibleTo(conversation, userId), before ? lt(messages.createdAt, before) : undefined))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit);
}

export async function getVisibleMessage(conversation: ChatConversation, userId: string, messageId: string, db: DbOrTx = getDb()): Promise<MessageRow | null> {
  const mid = hex(messageId);
  if (!mid) return null;
  const [row] = await db.select().from(messages).where(and(visibleTo(conversation, userId), eq(messages.id, mid))).limit(1);
  return row ?? null;
}

/**
 * A staff member sends a message: the message, the list preview, their own read state and the
 * other member's unread count, in one transaction. A conversation either had deleted comes back.
 */
export async function sendStaffMessage(conversation: ChatConversation, senderId: string, body: string, db: DbOrTx = getDb()): Promise<MessageRow> {
  const at = new Date();
  return db.transaction(async (tx) => {
    const [message] = await tx
      .insert(messages)
      .values({ id: newId(), tenantId: conversation.tenantId, conversationId: conversation.id, senderId, body, createdAt: at, updatedAt: at })
      .returning();
    await tx
      .update(conversations)
      .set({ lastMessageBody: body.slice(0, PREVIEW_LENGTH), lastMessageSenderId: senderId, lastMessageCreatedAt: at, lastMessageAt: at, updatedAt: at })
      .where(and(eq(conversations.id, conversation.id), eq(conversations.tenantId, conversation.tenantId)));
    await tx
      .update(conversationMembers)
      .set({
        hidden: false,
        unread: sql`case when ${conversationMembers.userId} = ${senderId} then 0 else ${conversationMembers.unread} + 1 end` as unknown as number,
        lastReadAt: sql`case when ${conversationMembers.userId} = ${senderId} then ${at.toISOString()}::timestamptz else ${conversationMembers.lastReadAt} end` as unknown as Date,
      })
      .where(eq(conversationMembers.conversationId, conversation.id));
    return message;
  });
}

/** Keep the list preview in step when the message it shows is edited or deleted. */
async function syncPreview(message: MessageRow, body: string, db: DbOrTx) {
  await db
    .update(conversations)
    .set({ lastMessageBody: body.slice(0, PREVIEW_LENGTH) })
    .where(
      and(
        eq(conversations.id, message.conversationId),
        eq(conversations.tenantId, message.tenantId),
        eq(conversations.lastMessageCreatedAt, message.createdAt),
        message.senderId ? eq(conversations.lastMessageSenderId, message.senderId) : isNull(conversations.lastMessageSenderId)
      )
    );
}

/** Change a message's text and mark it edited (with the preview). */
export async function editMessageBody(message: MessageRow, body: string, db: DbOrTx = getDb()): Promise<MessageRow> {
  return db.transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx.update(messages).set({ body, editedAt: now, updatedAt: now }).where(eq(messages.id, message.id)).returning();
    await syncPreview(row, body, tx);
    return row;
  });
}

/** Hide a message from one member's view. */
export async function hideMessageFor(messageId: string, userId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.insert(messageHiddenFor).values({ messageId, userId }).onConflictDoNothing();
}

/**
 * Delete a message for everyone: mark it deleted, show "Message deleted" in the preview, and take
 * it off the unread count of members who hadn't read it (`unreadOf`: everyone but the sender, or
 * the staff side of a support thread). Returns the deleted row, or the row as it was when it was
 * already deleted.
 */
export async function deleteMessageForEveryone(
  message: MessageRow,
  preview: string,
  unreadOf: { exceptUserId: string } | { position: number },
  db: DbOrTx = getDb()
): Promise<{ message: MessageRow; changed: boolean }> {
  return db.transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx
      .update(messages)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(eq(messages.id, message.id), isNull(messages.deletedAt)))
      .returning();
    if (!row) return { message, changed: false };
    await syncPreview(row, preview, tx);
    await tx
      .update(conversationMembers)
      .set({ unread: sql`${conversationMembers.unread} - 1` as unknown as number })
      .where(
        and(
          eq(conversationMembers.conversationId, row.conversationId),
          'exceptUserId' in unreadOf ? ne(conversationMembers.userId, unreadOf.exceptUserId) : eq(conversationMembers.position, unreadOf.position),
          gt(conversationMembers.unread, 0),
          or(isNull(conversationMembers.lastReadAt), lt(conversationMembers.lastReadAt, row.createdAt))
        )
      );
    return { message: row, changed: true };
  });
}

// ---------------------------------------------------------------------------------------------
// Support threads: counters
// ---------------------------------------------------------------------------------------------

/** Count a staff message unread for the platform team; returns the count before it. */
export async function bumpSupportUnread(conversationId: string, db: DbOrTx = getDb()): Promise<number | null> {
  const [row] = await db
    .update(conversations)
    .set({ supportUnread: sql`coalesce(${conversations.supportUnread}, 0) + 1` as unknown as number })
    .where(and(eq(conversations.id, conversationId), eq(conversations.kind, 'support')))
    .returning({ unread: conversations.supportUnread });
  return row ? (row.unread ?? 1) - 1 : null;
}

/** A staff message the team hadn't read was withdrawn: one less waiting. */
export async function dropSupportUnread(conversationId: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(conversations)
    .set({ supportUnread: sql`${conversations.supportUnread} - 1` as unknown as number })
    .where(and(eq(conversations.id, conversationId), gt(conversations.supportUnread, 0)));
}

export async function supportWaitingCount(db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(conversations)
    .where(and(eq(conversations.kind, 'support'), gt(conversations.supportUnread, 0)));
  return row?.n ?? 0;
}

/** The platform team has read the staff member's thread. */
export async function markSupportThreadRead(userId: string, db: DbOrTx = getDb()): Promise<void> {
  const id = hex(userId);
  if (!id) return;
  await db
    .update(conversations)
    .set({ supportUnread: 0, supportLastReadAt: new Date() })
    .where(and(eq(conversations.kind, 'support'), eq(conversations.memberKey, supportMemberKey(id))));
}

// ---------------------------------------------------------------------------------------------
// Support threads: the platform console
// ---------------------------------------------------------------------------------------------

const staffColumns = {
  userId: users.id,
  name: users.name,
  email: users.email,
  status: users.status,
  tenantId: users.tenantId,
  roleName: roles.name,
  roleLabel: roles.displayName,
};

/** Support threads with something in them, newest first; `waiting`: those with unread messages. */
export async function supportThreadsPage(opts: { waiting: boolean; q?: string; offset: number; limit: number }, db: DbOrTx = getDb()) {
  const q = opts.q?.trim().slice(0, 100);
  const where = and(
    eq(conversations.kind, 'support'),
    isNotNull(conversations.lastMessageAt),
    opts.waiting ? gt(conversations.supportUnread, 0) : undefined,
    q ? or(ilike(users.name, likeText(q)), ilike(users.email, likeText(q))) : undefined
  );
  const base = () =>
    db
      .select({
        conversationId: conversations.id,
        tenantId: conversations.tenantId,
        lastMessageBody: conversations.lastMessageBody,
        lastMessageSenderId: conversations.lastMessageSenderId,
        lastMessageAt: conversations.lastMessageAt,
        supportUnread: conversations.supportUnread,
        memberId: conversationMembers.userId,
        name: users.name,
        email: users.email,
        roleName: roles.name,
        roleLabel: roles.displayName,
      })
      .from(conversations)
      .leftJoin(conversationMembers, and(eq(conversationMembers.conversationId, conversations.id), eq(conversationMembers.position, 0)))
      .leftJoin(users, eq(users.id, conversationMembers.userId))
      .leftJoin(roles, eq(roles.id, users.roleId));
  const [rows, [total]] = await Promise.all([
    base().where(where).orderBy(desc(conversations.lastMessageAt)).offset(opts.offset).limit(opts.limit),
    db
      .select({ n: count() })
      .from(conversations)
      .leftJoin(conversationMembers, and(eq(conversationMembers.conversationId, conversations.id), eq(conversationMembers.position, 0)))
      .leftJoin(users, eq(users.id, conversationMembers.userId))
      .where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** Waiting threads, longest-quiet first, with their staff member and when the wait began. */
export async function waitingSupportThreads(limit: number, db: DbOrTx = getDb()) {
  const rows = await db
    .select({
      id: conversations.id,
      tenantId: conversations.tenantId,
      lastMessageAt: conversations.lastMessageAt,
      supportLastReadAt: conversations.supportLastReadAt,
      memberId: conversationMembers.userId,
    })
    .from(conversations)
    .leftJoin(conversationMembers, and(eq(conversationMembers.conversationId, conversations.id), eq(conversationMembers.position, 0)))
    .where(and(eq(conversations.kind, 'support'), gt(conversations.supportUnread, 0)))
    .orderBy(asc(conversations.lastMessageAt))
    .limit(limit);
  if (!rows.length) return [];
  // The first staff message after the team last read each thread.
  const firsts = await db
    .selectDistinctOn([messages.conversationId], { conversationId: messages.conversationId, createdAt: messages.createdAt })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(
        inArray(messages.conversationId, rows.map((r) => r.id)),
        sql`${messages.fromSupport} is not true`,
        isNull(messages.deletedAt),
        sql`${messages.createdAt} > coalesce(${conversations.supportLastReadAt}, 'epoch'::timestamptz)`
      )
    )
    .orderBy(messages.conversationId, asc(messages.createdAt));
  const first = new Map(firsts.map((f) => [f.conversationId, f.createdAt]));
  return rows.map((r) => ({ ...r, firstUnreadAt: first.get(r.id) ?? null }));
}

/** Waiting threads and the unread messages in them. */
export async function supportUnreadTotals(db: DbOrTx = getDb()) {
  const [row] = await db
    .select({ threads: count(), n: sql<number>`coalesce(sum(${conversations.supportUnread}), 0)::int` })
    .from(conversations)
    .where(and(eq(conversations.kind, 'support'), gt(conversations.supportUnread, 0)));
  return { threads: row?.threads ?? 0, n: row?.n ?? 0 };
}

/** Undeleted messages since `since` in support threads active since then, oldest first. */
export function supportMessagesSince(since: Date, cap: number, db: DbOrTx = getDb()) {
  return db
    .select({ tenantId: messages.tenantId, conversationId: messages.conversationId, fromSupport: messages.fromSupport, createdAt: messages.createdAt })
    .from(messages)
    .where(
      and(
        inArray(
          messages.conversationId,
          db
            .select({ id: conversations.id })
            .from(conversations)
            .where(and(eq(conversations.kind, 'support'), gte(conversations.lastMessageAt, since)))
        ),
        gte(messages.createdAt, since),
        isNull(messages.deletedAt)
      )
    )
    .orderBy(asc(messages.createdAt))
    .limit(cap);
}

/** A clinic user (any clinic) with role and status, or null for unknown or clinic-less users. */
export async function clinicStaffMember(userId: string, db: DbOrTx = getDb()) {
  const id = hex(userId);
  if (!id) return null;
  const [row] = await db
    .select(staffColumns)
    .from(users)
    .leftJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(users.id, id), isNotNull(users.tenantId)))
    .limit(1);
  return row ?? null;
}

/** Active staff of every clinic matching a name or email, by name. */
export function searchClinicStaff(term: string, limit: number, db: DbOrTx = getDb()) {
  return db
    .select(staffColumns)
    .from(users)
    .leftJoin(roles, eq(roles.id, users.roleId))
    .where(and(isNotNull(users.tenantId), eq(users.status, 'active'), or(ilike(users.name, likeText(term)), ilike(users.email, likeText(term)))))
    .orderBy(asc(users.name))
    .limit(limit);
}

/** The staff member's support thread, without members, or null before either side writes. */
export async function findSupportThread(userId: string, db: DbOrTx = getDb()): Promise<ConversationRow | null> {
  const id = hex(userId);
  if (!id) return null;
  const [row] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.kind, 'support'), eq(conversations.memberKey, supportMemberKey(id))))
    .limit(1);
  return row ?? null;
}

/** The newest messages of a thread, newest first, deleted ones included. */
export function threadMessages(conversation: Pick<ConversationRow, 'id' | 'tenantId'>, limit: number, db: DbOrTx = getDb()) {
  return db
    .select()
    .from(messages)
    .where(and(eq(messages.tenantId, conversation.tenantId), eq(messages.conversationId, conversation.id)))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit);
}

/** A message the support team wrote in this thread. */
export async function findSupportMessage(conversation: Pick<ConversationRow, 'id' | 'tenantId'>, messageId: string, db: DbOrTx = getDb()): Promise<MessageRow | null> {
  const mid = hex(messageId);
  if (!mid) return null;
  const [row] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, mid), eq(messages.conversationId, conversation.id), eq(messages.tenantId, conversation.tenantId), eq(messages.fromSupport, true)))
    .limit(1);
  return row ?? null;
}

/**
 * The support team wrote in these threads (one message each, all at `at`): the preview, back in
 * the staff member's list with one more unread, and nothing left waiting on the team.
 */
async function deliverSupportMessages(
  threads: { id: string; tenantId: string }[],
  m: { body: string; agentEmail: string; at: Date; broadcastId?: string },
  db: DbOrTx
): Promise<MessageRow[]> {
  if (!threads.length) return [];
  const written = await db
    .insert(messages)
    .values(
      threads.map((t) => ({
        id: newId(),
        tenantId: t.tenantId,
        conversationId: t.id,
        fromSupport: true,
        supportAgentEmail: m.agentEmail,
        broadcastId: m.broadcastId ?? null,
        body: m.body,
        createdAt: m.at,
        updatedAt: m.at,
      }))
    )
    .returning();
  const ids = threads.map((t) => t.id);
  await db
    .update(conversations)
    .set({
      lastMessageBody: m.body.slice(0, PREVIEW_LENGTH),
      lastMessageSenderId: null,
      lastMessageCreatedAt: m.at,
      lastMessageAt: m.at,
      supportUnread: 0,
      supportLastReadAt: m.at,
      updatedAt: m.at,
    })
    .where(inArray(conversations.id, ids));
  await db
    .update(conversationMembers)
    .set({ hidden: false, unread: sql`${conversationMembers.unread} + 1` as unknown as number })
    .where(and(inArray(conversationMembers.conversationId, ids), eq(conversationMembers.position, 0)));
  return written;
}

/** The support team writes to one staff member (thread created if needed). */
export async function writeSupportMessage(tenantId: string, userId: string, agentEmail: string, body: string, db: DbOrTx = getDb()) {
  const { conversation, created } = await ensureSupportThread(tenantId, userId, db);
  const [message] = await db.transaction((tx) => deliverSupportMessages([conversation], { body, agentEmail, at: new Date() }, tx));
  return { conversation, created, message };
}

// ---------------------------------------------------------------------------------------------
// Support broadcasts
// ---------------------------------------------------------------------------------------------

/** Active clinics among these ids (or all active clinics), up to `limit`. */
export async function activeClinicIds(ids: string[], limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const wanted = ids.map(hex).filter((id): id is string => !!id);
  if (ids.length && !wanted.length) return [];
  const rows = await db
    .select({ id: tenants.id })
    .from(tenants)
    .where(and(eq(tenants.status, 'active'), wanted.length ? inArray(tenants.id, wanted) : undefined))
    .limit(limit);
  return rows.map((r) => r.id);
}

export async function createSupportBroadcast(
  b: { body: string; audience: 'admins' | 'all-staff'; tenantIds: string[]; sentByEmail: string },
  db: DbOrTx = getDb()
): Promise<string> {
  const id = newId();
  await db.transaction(async (tx) => {
    await tx.insert(supportBroadcasts).values({ id, body: b.body, audience: b.audience, sentByEmail: b.sentByEmail });
    const tenantIds = [...new Set(b.tenantIds.map(hex).filter((t): t is string => !!t))];
    if (tenantIds.length) await tx.insert(supportBroadcastTenants).values(tenantIds.map((tenantId) => ({ supportBroadcastId: id, tenantId })));
  });
  return id;
}

/**
 * One clinic's share of a broadcast: support threads for every recipient (created when missing),
 * the message in each, and the broadcast's running counts. Returns how many threads got it.
 */
export async function deliverBroadcastToClinic(
  broadcastId: string,
  tenantId: string,
  userIds: string[],
  m: { body: string; agentEmail: string },
  totals: { clinics: number; recipients: number },
  db: DbOrTx = getDb()
): Promise<number> {
  return db.transaction(async (tx) => {
    const keys = userIds.map(supportMemberKey);
    const inserted = await tx
      .insert(conversations)
      .values(userIds.map((_, i) => ({ id: newId(), tenantId, memberKey: keys[i], kind: 'support' as const, supportUnread: 0 })))
      .onConflictDoNothing({ target: [conversations.tenantId, conversations.memberKey] })
      .returning({ id: conversations.id, memberKey: conversations.memberKey });
    if (inserted.length) {
      const userOf = new Map(keys.map((k, i) => [k, userIds[i]]));
      await tx.insert(conversationMembers).values(inserted.map((c) => ({ conversationId: c.id, userId: userOf.get(c.memberKey)!, position: 0 })));
    }
    const threads = await tx
      .select({ id: conversations.id, tenantId: conversations.tenantId })
      .from(conversations)
      .where(and(eq(conversations.tenantId, tenantId), inArray(conversations.memberKey, keys)));
    await deliverSupportMessages(threads, { ...m, at: new Date(), broadcastId }, tx);
    await tx
      .update(supportBroadcasts)
      .set({ clinics: totals.clinics + 1, recipients: totals.recipients + threads.length })
      .where(eq(supportBroadcasts.id, broadcastId));
    return threads.length;
  });
}

/** Broadcasts sent, newest first, with the clinics they were addressed to. */
export async function listSupportBroadcasts(limit: number, db: DbOrTx = getDb()) {
  const rows = await db.select().from(supportBroadcasts).orderBy(desc(supportBroadcasts.createdAt)).limit(limit);
  if (!rows.length) return [];
  const links = await db
    .select()
    .from(supportBroadcastTenants)
    .where(inArray(supportBroadcastTenants.supportBroadcastId, rows.map((r) => r.id)));
  return rows.map((r) => ({ ...r, tenantIds: links.filter((l) => l.supportBroadcastId === r.id).map((l) => l.tenantId) }));
}
