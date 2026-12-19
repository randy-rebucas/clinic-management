import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {
    throw new Error('outside a request');
  },
}));
vi.mock('@/lib/push-notifications', () => ({ sendPushToUser: vi.fn(async () => {}) }));
vi.mock('@/lib/email', () => ({ sendEmail: vi.fn(async () => ({ success: true })), escapeHtml: (s: string) => s }));

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { auditLogs, conversationMembers, conversations, messages, roles, supportBroadcasts, tenants, users } from '@/lib/db/schema';
import {
  clearConversationForMe,
  deleteMessageForEveryone,
  editMessageBody,
  findMemberConversation,
  getVisibleMessage,
  hideMessageFor,
  listMyConversations,
  markConversationRead,
  markConversationUnread,
  myTotalUnread,
  sendStaffMessage,
  startDirectConversation,
  visibleMessagesChangedSince,
  visibleMessagesPage,
} from '@/lib/data/chat';
import {
  broadcastSupportMessage,
  deleteSupportMessage,
  editSupportMessage,
  listSupportBroadcasts,
  listSupportThreads,
  loadSupportChatStats,
  loadSupportThread,
  markSupportThreadRead,
  noteStaffMessageToSupport,
  noteStaffMessageWithdrawn,
  searchStaff,
  sendSupportMessage,
  supportWaitingCount,
  upsertSupportThread,
} from '@/lib/support-chat';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: `${subdomain} clinic`, subdomain, email: `${subdomain}@clinic.ph` });
  return id;
}

async function user(tenantId: string, roleName: 'admin' | 'doctor' | 'nurse', name: string) {
  let [role] = await db().select().from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, roleName)));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: roleName, displayName: roleName === 'admin' ? 'Administrator' : roleName, tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name, email: `${name.toLowerCase().replace(/\W/g, '')}@x.dev`, password: 'x' });
  return id;
}

const memberRow = async (conversationId: string, userId: string) =>
  (await db().select().from(conversationMembers).where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, userId))))[0];

beforeEach(resetDb);
afterAll(closeDb);

describe('staff chat', () => {
  it('starts one conversation per pair, even when both start it at once', async () => {
    const t = await tenant('alpha');
    const a = await user(t, 'doctor', 'Ana');
    const b = await user(t, 'nurse', 'Ben');
    const results = await Promise.all([startDirectConversation(t, a, b), startDirectConversation(t, b, a), startDirectConversation(t, a, b)]);
    expect(new Set(results.map((r) => r.conversation.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results[0].conversation.members.map((m) => m.userId).sort()).toEqual([a, b].sort());
    expect(await db().select().from(conversations)).toHaveLength(1);
  });

  it('sends, counts unread, brings back a deleted conversation, and marks read and unread', async () => {
    const t = await tenant('alpha');
    const a = await user(t, 'doctor', 'Ana');
    const b = await user(t, 'nurse', 'Ben');
    const { conversation } = await startDirectConversation(t, a, b);
    expect(await listMyConversations(t, a, 50)).toHaveLength(0); // nothing sent yet

    await clearConversationForMe(t, b, conversation.id);
    const sent = await sendStaffMessage(conversation, a, 'Hello Ben');
    expect(sent.body).toBe('Hello Ben');
    expect(await memberRow(conversation.id, a)).toMatchObject({ unread: 0, hidden: false });
    expect(await memberRow(conversation.id, b)).toMatchObject({ unread: 1, hidden: false });
    expect(await myTotalUnread(t, b)).toBe(1);

    const [mine] = await listMyConversations(t, b, 50);
    expect(mine).toMatchObject({ id: conversation.id, lastMessageBody: 'Hello Ben', lastMessageSenderId: a });

    expect(await markConversationRead(t, b, conversation.id)).toBe(true);
    expect(await myTotalUnread(t, b)).toBe(0);
    expect(await markConversationUnread(t, b, conversation.id)).toBe(true);
    expect(await myTotalUnread(t, b)).toBe(1);

    // Another clinic's user is not a member.
    const other = await tenant('beta');
    expect(await markConversationRead(other, b, conversation.id)).toBe(false);
    expect(await findMemberConversation(t, await user(t, 'nurse', 'Cy'), conversation.id)).toBeNull();
  });

  it('hides history before a clear and messages hidden for one member', async () => {
    const t = await tenant('alpha');
    const a = await user(t, 'doctor', 'Ana');
    const b = await user(t, 'nurse', 'Ben');
    const { conversation } = await startDirectConversation(t, a, b);
    const first = await sendStaffMessage(conversation, a, 'one');
    await new Promise((r) => setTimeout(r, 5));
    await clearConversationForMe(t, b, conversation.id);
    await new Promise((r) => setTimeout(r, 5));
    const second = await sendStaffMessage(conversation, a, 'two');
    const third = await sendStaffMessage(conversation, b, 'three');
    await hideMessageFor(third.id, b);
    await hideMessageFor(third.id, b);

    const forB = (await findMemberConversation(t, b, conversation.id))!;
    expect((await visibleMessagesPage(forB, b, null, 10)).map((m) => m.body)).toEqual(['two']);
    const forA = (await findMemberConversation(t, a, conversation.id))!;
    expect((await visibleMessagesPage(forA, a, null, 10)).map((m) => m.body)).toEqual(['three', 'two', 'one']);
    expect((await visibleMessagesPage(forA, a, second.createdAt, 10)).map((m) => m.body)).toEqual(['one']);
    expect((await visibleMessagesChangedSince(forA, a, second.createdAt, 10)).map((m) => m.body)).toEqual(['two', 'three']);
    expect(await getVisibleMessage(forB, b, first.id)).toBeNull();
  });

  it('edits and deletes keep the preview in step and take an unread message off the count', async () => {
    const t = await tenant('alpha');
    const a = await user(t, 'doctor', 'Ana');
    const b = await user(t, 'nurse', 'Ben');
    const { conversation } = await startDirectConversation(t, a, b);
    const m = await sendStaffMessage(conversation, a, 'typo');
    const edited = await editMessageBody(m, 'fixed');
    expect(edited.editedAt).toBeInstanceOf(Date);
    expect((await findMemberConversation(t, a, conversation.id))?.lastMessageBody).toBe('fixed');

    const gone = await deleteMessageForEveryone(edited, 'Message deleted', { exceptUserId: a });
    expect(gone.changed).toBe(true);
    expect(gone.message.deletedAt).toBeInstanceOf(Date);
    expect((await findMemberConversation(t, a, conversation.id))?.lastMessageBody).toBe('Message deleted');
    expect(await memberRow(conversation.id, b)).toMatchObject({ unread: 0 });
    expect((await deleteMessageForEveryone(gone.message, 'x', { exceptUserId: a })).changed).toBe(false);

    // An older message's edit leaves the preview alone.
    const older = await sendStaffMessage(conversation, a, 'older');
    await sendStaffMessage(conversation, b, 'newest');
    await editMessageBody(older, 'older, edited');
    expect((await findMemberConversation(t, a, conversation.id))?.lastMessageBody).toBe('newest');
  });
});

describe('support chat', () => {
  it('counts staff messages for the team and emails only when a thread starts waiting', async () => {
    const t = await tenant('alpha');
    const a = await user(t, 'admin', 'Ana');
    const { conversation, created } = await upsertSupportThread(t, a);
    expect(created).toBe(true);
    expect((await upsertSupportThread(t, a)).created).toBe(false);

    const m1 = await sendStaffMessage(conversation, a, 'Help please');
    await noteStaffMessageToSupport(conversation.id, { name: 'Ana' }, 'Alpha', a);
    await sendStaffMessage(conversation, a, 'Still there?');
    await noteStaffMessageToSupport(conversation.id, { name: 'Ana' }, 'Alpha', a);
    expect(await supportWaitingCount()).toBe(1);
    const [row] = await db().select().from(conversations);
    expect(row.supportUnread).toBe(2);

    await noteStaffMessageWithdrawn(row, m1.createdAt);
    expect((await db().select().from(conversations))[0].supportUnread).toBe(1);

    const listed = await listSupportThreads({ view: 'waiting' });
    expect(listed.threads).toEqual([
      expect.objectContaining({ userId: a, name: 'Ana', role: 'Administrator', clinic: { id: t, name: 'alpha clinic' }, unread: 1, lastMessage: { body: 'Still there?', fromSupport: false } }),
    ]);
    expect((await listSupportThreads({ view: 'all', q: 'nobody' })).threads).toHaveLength(0);
    expect((await listSupportThreads({ view: 'all', q: 'ANA' })).total).toBe(1);

    const stats = await loadSupportChatStats();
    expect(stats).toMatchObject({ waitingThreads: 1, unreadMessages: 1, longestWait: { userId: a, name: 'Ana' } });
    expect(stats.byWeek.at(-1)).toMatchObject({ fromStaff: 2, fromUs: 0 });

    await markSupportThreadRead(a);
    expect(await supportWaitingCount()).toBe(0);
  });

  it('the team writes, edits and deletes its own messages; the staff member sees one unread', async () => {
    const t = await tenant('alpha');
    const a = await user(t, 'admin', 'Ana');
    const sent = await sendSupportMessage({ agentEmail: 'agent@platform.dev', userId: a, body: 'Hi from support' });
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    const [thread] = await db().select().from(conversations);
    expect(thread).toMatchObject({ kind: 'support', lastMessageBody: 'Hi from support', lastMessageSenderId: null, supportUnread: 0 });
    expect(await memberRow(thread.id, a)).toMatchObject({ unread: 1, position: 0 });
    expect((await db().select().from(auditLogs)).map((l) => l.userRole)).toEqual(['platform-support']);

    expect((await editSupportMessage({ agentEmail: 'other@platform.dev', userId: a, messageId: sent.message.id, body: 'x' })).ok).toBe(false);
    const edited = await editSupportMessage({ agentEmail: 'agent@platform.dev', userId: a, messageId: sent.message.id, body: 'Hi again' });
    expect(edited).toMatchObject({ ok: true, message: { body: 'Hi again', edited: true } });
    expect((await db().select().from(conversations))[0].lastMessageBody).toBe('Hi again');

    const deleted = await deleteSupportMessage({ agentEmail: 'agent@platform.dev', userId: a, messageId: sent.message.id });
    expect(deleted).toMatchObject({ ok: true, message: { deleted: true, body: '' } });
    expect(await memberRow(thread.id, a)).toMatchObject({ unread: 0 });

    const loaded = await loadSupportThread(a);
    expect(loaded?.person).toMatchObject({ userId: a, name: 'Ana', active: true, clinic: { id: t, name: 'alpha clinic' } });
    expect(loaded?.messages).toEqual([expect.objectContaining({ fromSupport: true, deleted: true })]);
    expect((await searchStaff('an')).map((p) => p.userId)).toEqual([a]);
  });

  it('broadcasts into every admin’s thread of the chosen clinics and records the counts', async () => {
    const a = await tenant('alpha');
    const b = await tenant('beta');
    const ana = await user(a, 'admin', 'Ana');
    await user(a, 'nurse', 'Ned');
    const bea = await user(b, 'admin', 'Bea');
    await upsertSupportThread(a, ana); // one thread exists already

    const result = await broadcastSupportMessage({ agentEmail: 'agent@platform.dev', body: 'Maintenance tonight', audience: 'admins', tenantIds: [] });
    expect(result).toMatchObject({ ok: true, clinics: 2, recipients: 2 });
    expect(await db().select().from(conversations)).toHaveLength(2);
    const written = await db().select().from(messages);
    expect(written.map((m) => m.body)).toEqual(['Maintenance tonight', 'Maintenance tonight']);
    expect(new Set(written.map((m) => m.broadcastId))).toEqual(new Set([result.ok ? result.id : '']));
    const [record] = await db().select().from(supportBroadcasts);
    expect(record).toMatchObject({ clinics: 2, recipients: 2, audience: 'admins' });
    expect((await listSupportBroadcasts()).map((r) => r.clinicNames)).toEqual([[]]);
    for (const id of [ana, bea]) {
      const [c] = await db().select().from(conversationMembers).where(eq(conversationMembers.userId, id));
      expect(c.unread).toBe(1);
    }

    const only = await broadcastSupportMessage({ agentEmail: 'agent@platform.dev', body: 'Just beta', audience: 'all-staff', tenantIds: [b] });
    expect(only).toMatchObject({ ok: true, clinics: 1, recipients: 1 });
    expect((await listSupportBroadcasts())[0].clinicNames).toEqual(['beta clinic']);
  });
});
