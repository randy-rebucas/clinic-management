import 'server-only';
import { createAuditLog } from '@/lib/audit';
import { isHexId } from '@/lib/db/ids';
import { clinicDisplayNames } from '@/lib/data/tenants';
import { getUserSummary } from '@/lib/data/users';
import {
  activeClinicIds,
  bumpSupportUnread,
  clinicStaffMember,
  createSupportBroadcast,
  deleteMessageForEveryone,
  deliverBroadcastToClinic,
  dropSupportUnread,
  editMessageBody,
  ensureSupportThread,
  findSupportMessage as findSupportMessageRow,
  findSupportThread,
  listSupportBroadcasts as listSupportBroadcastRows,
  markSupportThreadRead as markThreadRead,
  searchClinicStaff,
  supportMessagesSince,
  supportThreadsPage,
  supportUnreadTotals,
  supportWaitingCount as countWaiting,
  threadMessages,
  waitingSupportThreads,
  writeSupportMessage,
  type ConversationRow,
  type MessageRow,
} from '@/lib/data/chat';
import { escapeHtml, sendEmail } from '@/lib/email';
import { resolveStaffAudience } from '@/lib/notify';
import { platformAdminEmails } from '@/lib/platform-auth';
import { sendPushToUser } from '@/lib/push-notifications';
import { DELETED_MESSAGE_PREVIEW, canEditMessage } from '@/lib/messaging';

/**
 * Support chat: each clinic staff member has one thread with the MyClinicSoft platform team,
 * started by either side. The platform team sees every support thread (never staff-to-staff
 * conversations), messages any staff member, and broadcasts into many threads at once.
 *
 * In the clinic's audit log the platform team appears as SUPPORT_AUDIT_ROLE, named by email.
 */

export const SUPPORT_AUDIT_ROLE = 'platform-support';

/** Clinics one broadcast may reach, and people in all. */
export const BROADCAST_MAX_CLINICS = 2000;
export const BROADCAST_MAX_RECIPIENTS = 5000;

// ── Threads ────────────────────────────────────────────────────────────────────

/** The staff member's support thread, created on first use. `created` is true the first time. */
export async function upsertSupportThread(tenantId: string, userId: string) {
  return ensureSupportThread(tenantId, userId);
}

/**
 * A staff member wrote in their support thread: count it unread for the platform team, and email
 * the team when the thread starts waiting (not on every message). The email names who is waiting,
 * not what they wrote: chats can mention patients.
 */
export async function noteStaffMessageToSupport(conversationId: string, from: { name?: string; email?: string }, clinicName: string, userId: string) {
  const before = await bumpSupportUnread(conversationId);
  if (before === null || before > 0) return;
  const to = platformAdminEmails();
  if (!to.length) return;
  const root = process.env.ROOT_DOMAIN?.split(':')[0];
  const base = process.env.NEXT_PUBLIC_APP_URL || (root ? `https://${root}` : '');
  const who = from.name || from.email || 'A staff member';
  // Not awaited: the staff member's send shouldn't wait on the mail server.
  sendEmail({
    to,
    subject: `Support chat: ${who} at ${clinicName}`,
    html: `<p>${escapeHtml(who)} at ${escapeHtml(clinicName)} wrote in support chat.</p><p><a href="${escapeHtml(`${base}/platform/chat/${userId}`)}">Open the conversation in the platform console</a></p>`,
  }).catch((error) => console.error('[support-chat] Failed to notify platform team:', error));
}

/** The staff member deleted a message for everyone: it no longer waits on the platform team. */
export async function noteStaffMessageWithdrawn(conversation: Pick<ConversationRow, 'id' | 'kind' | 'supportLastReadAt'>, sentAt: Date) {
  if (conversation.kind !== 'support') return;
  if (conversation.supportLastReadAt && conversation.supportLastReadAt >= sentAt) return;
  await dropSupportUnread(conversation.id);
}

// ── Platform console: reading ──────────────────────────────────────────────────

export interface SupportThreadRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  clinic: { id: string; name: string } | null;
  lastMessage: { body: string; fromSupport: boolean } | null;
  lastMessageAt: string | null;
  unread: number;
}

export type SupportChatView = 'waiting' | 'all';
const PAGE_SIZE = 30;

const clinicNames = (ids: unknown[]) => clinicDisplayNames(ids);

/** Support threads with something in them, newest first; `waiting` is those with unread messages. */
export async function listSupportThreads(opts: { view: SupportChatView; q?: string; page?: number }) {
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const [{ rows, total }, waiting] = await Promise.all([
    supportThreadsPage({ waiting: opts.view === 'waiting', q: opts.q, offset: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE }),
    supportWaitingCount(),
  ]);
  const clinics = await clinicNames(rows.map((r) => r.tenantId));

  const threads: SupportThreadRow[] = rows.map((r) => ({
    userId: r.memberId ?? '',
    name: r.name || 'Former staff member',
    email: r.email || '',
    role: r.roleLabel || r.roleName || '',
    clinic: clinics.has(r.tenantId) ? { id: r.tenantId, name: clinics.get(r.tenantId)! } : null,
    lastMessage: r.lastMessageBody ? { body: r.lastMessageBody, fromSupport: !r.lastMessageSenderId } : null,
    lastMessageAt: r.lastMessageAt ? new Date(r.lastMessageAt).toISOString() : null,
    unread: r.supportUnread ?? 0,
  }));
  return { threads, total, waiting, page, pageSize: PAGE_SIZE };
}

export const CHAT_WEEKS = 12;
/** Reply times and busiest clinics are measured over this many days. */
export const CHAT_REPLY_DAYS = 30;
/** Waiting threads whose wait start is looked up (one indexed query each). */
const WAIT_LOOKUP_MAX = 100;
/** Messages read to build the weekly series; past this the series is marked partial. */
const STATS_MESSAGE_CAP = 20_000;
const HOUR_MS = 60 * 60 * 1000;

export interface SupportChatStats {
  asOf: string;
  waitingThreads: number;
  unreadMessages: number;
  /** userId → when the oldest unread message from them arrived. */
  waitingSince: Record<string, string>;
  longestWait: { userId: string; name: string; since: string } | null;
  /** Messages per week (Monday starts), oldest first. */
  byWeek: Array<{ weekStart: string; fromStaff: number; fromUs: number }>;
  /** Over the last CHAT_REPLY_DAYS days: how long staff waited for our next message. */
  reply: { medianHours: number | null; replied: number };
  busiestClinics: Array<{ id: string; name: string; messages: number }>;
  partial: boolean;
}

function mondayUtc(d: Date): Date {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x;
}

/** Inbox health for the chat page. Reads only support threads active in the last CHAT_WEEKS weeks. */
export async function loadSupportChatStats(): Promise<SupportChatStats> {
  const now = new Date();
  const firstWeek = new Date(mondayUtc(now).getTime() - (CHAT_WEEKS - 1) * 7 * 24 * HOUR_MS);
  const replySince = new Date(now.getTime() - CHAT_REPLY_DAYS * 24 * HOUR_MS);

  // When each waiting thread started waiting: the first staff message after we last read it.
  const waiting = await waitingSupportThreads(WAIT_LOOKUP_MAX);
  const waitingSince: Record<string, string> = {};
  let longest: { userId: string; since: Date } | null = null;
  for (const c of waiting) {
    const uid = c.memberId ?? '';
    const at = c.firstUnreadAt ? new Date(c.firstUnreadAt) : new Date(c.lastMessageAt ?? now);
    waitingSince[uid] = at.toISOString();
    if (!longest || at < longest.since) longest = { userId: uid, since: at };
  }
  const [unreadTotals, longestUser, messages] = await Promise.all([
    supportUnreadTotals(),
    longest ? getUserSummary((longest as { userId: string }).userId) : null,
    supportMessagesSince(firstWeek, STATS_MESSAGE_CAP),
  ]);

  const weeks = new Map<string, { fromStaff: number; fromUs: number }>();
  const byClinic = new Map<string, number>();
  const waitStart = new Map<string, Date>();
  const replyHours: number[] = [];
  for (const m of messages) {
    const at = new Date(m.createdAt);
    const ws = mondayUtc(at).toISOString();
    const w = weeks.get(ws) ?? { fromStaff: 0, fromUs: 0 };
    if (m.fromSupport) w.fromUs++;
    else w.fromStaff++;
    weeks.set(ws, w);

    const conv = m.conversationId;
    if (m.fromSupport) {
      const started = waitStart.get(conv);
      if (started && started >= replySince) replyHours.push((at.getTime() - started.getTime()) / HOUR_MS);
      waitStart.delete(conv);
    } else {
      if (!waitStart.has(conv)) waitStart.set(conv, at);
      if (at >= replySince) byClinic.set(m.tenantId, (byClinic.get(m.tenantId) ?? 0) + 1);
    }
  }
  replyHours.sort((a, b) => a - b);
  const mid = replyHours.length >> 1;
  const medianHours = !replyHours.length ? null : replyHours.length % 2 ? replyHours[mid] : (replyHours[mid - 1] + replyHours[mid]) / 2;

  const top = [...byClinic.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const names = await clinicNames(top.map(([id]) => id));
  const longestWait = longest as { userId: string; since: Date } | null;

  return {
    asOf: now.toISOString(),
    waitingThreads: unreadTotals.threads,
    unreadMessages: unreadTotals.n,
    waitingSince,
    longestWait: longestWait
      ? { userId: longestWait.userId, name: longestUser?.name || longestUser?.email || 'Former staff member', since: longestWait.since.toISOString() }
      : null,
    byWeek: Array.from({ length: CHAT_WEEKS }, (_, i) => {
      const ws = new Date(firstWeek.getTime() + i * 7 * 24 * HOUR_MS).toISOString();
      return { weekStart: ws, ...(weeks.get(ws) ?? { fromStaff: 0, fromUs: 0 }) };
    }),
    reply: { medianHours, replied: replyHours.length },
    busiestClinics: top.map(([id, n]) => ({ id, name: names.get(id) ?? 'Unknown clinic', messages: n })),
    partial: messages.length >= STATS_MESSAGE_CAP,
  };
}

/** Threads with messages the platform team hasn't read. */
export async function supportWaitingCount() {
  return countWaiting();
}

export interface SupportChatMessage {
  id: string;
  fromSupport: boolean;
  /** Which platform admin wrote it. */
  agentEmail: string | null;
  body: string;
  deleted: boolean;
  edited: boolean;
  createdAt: string;
}

export interface SupportChatPerson {
  userId: string;
  name: string;
  email: string;
  role: string;
  active: boolean;
  clinic: { id: string; name: string };
}

const MESSAGE_PAGE = 200;

const toSupportChatMessage = (m: MessageRow): SupportChatMessage => ({
  id: m.id,
  fromSupport: Boolean(m.fromSupport),
  agentEmail: m.supportAgentEmail ?? null,
  body: m.deletedAt ? '' : m.body,
  deleted: Boolean(m.deletedAt),
  edited: Boolean(m.editedAt) && !m.deletedAt,
  createdAt: new Date(m.createdAt).toISOString(),
});

/** A staff member and their support thread (null until either side writes). */
export async function loadSupportThread(userId: string): Promise<{ person: SupportChatPerson; messages: SupportChatMessage[]; hasOlder: boolean } | null> {
  if (!isHexId(userId)) return null;
  const user = await clinicStaffMember(userId);
  if (!user?.tenantId) return null;
  const clinics = await clinicNames([user.tenantId]);
  const person: SupportChatPerson = {
    userId: user.userId,
    name: user.name || user.email,
    email: user.email,
    role: user.roleLabel || user.roleName || '',
    active: user.status === 'active',
    clinic: { id: user.tenantId, name: clinics.get(user.tenantId) ?? 'Unknown clinic' },
  };

  const conversation = await findSupportThread(user.userId);
  if (!conversation || conversation.tenantId !== user.tenantId) return { person, messages: [], hasOlder: false };
  const rows = await threadMessages(conversation, MESSAGE_PAGE + 1);
  const messages = rows.slice(0, MESSAGE_PAGE).reverse().map(toSupportChatMessage);
  return { person, messages, hasOlder: rows.length > MESSAGE_PAGE };
}

/** The platform team has read the thread. */
export async function markSupportThreadRead(userId: string) {
  if (!isHexId(userId)) return;
  await markThreadRead(userId);
}

/** Active staff across every clinic, by name or email, to start a thread with. */
export async function searchStaff(q: string): Promise<SupportChatPerson[]> {
  const term = q.trim().slice(0, 100);
  if (term.length < 2) return [];
  const users = await searchClinicStaff(term, 20);
  const clinics = await clinicNames(users.map((u) => u.tenantId));
  return users.map((u) => ({
    userId: u.userId,
    name: u.name || u.email,
    email: u.email,
    role: u.roleLabel || u.roleName || '',
    active: true,
    clinic: { id: String(u.tenantId), name: clinics.get(String(u.tenantId)) ?? 'Unknown clinic' },
  }));
}

// ── Platform console: writing ──────────────────────────────────────────────────

function auditSupport(tenantId: string, agentEmail: string, entry: { action: 'create' | 'update' | 'delete'; resourceId?: unknown; description: string; metadata?: Record<string, unknown> }) {
  return createAuditLog({
    userEmail: agentEmail,
    userRole: SUPPORT_AUDIT_ROLE,
    tenantId,
    action: entry.action,
    resource: 'message',
    resourceId: entry.resourceId ? String(entry.resourceId) : undefined,
    description: entry.description,
    metadata: entry.metadata,
  });
}

/** The platform team writes to one staff member. */
export async function sendSupportMessage(opts: { agentEmail: string; userId: string; body: string }): Promise<{ ok: true; message: SupportChatMessage } | { ok: false; status: number; error: string }> {
  if (!isHexId(opts.userId)) return { ok: false, status: 404, error: 'Staff member not found' };
  const user = await clinicStaffMember(opts.userId);
  if (!user?.tenantId) return { ok: false, status: 404, error: 'Staff member not found' };
  if (user.status !== 'active') return { ok: false, status: 409, error: 'This account is inactive, so they can’t read messages.' };

  const tenantId = user.tenantId;
  const { conversation, created, message } = await writeSupportMessage(tenantId, user.userId, opts.agentEmail, opts.body);

  await auditSupport(tenantId, opts.agentEmail, {
    action: 'create',
    resourceId: message.id,
    description: `MyClinicSoft Support ${created ? 'started a support conversation with' : 'messaged'} ${user.name || 'a staff member'}`,
    metadata: { conversationId: conversation.id },
  });

  sendPushToUser(
    user.userId,
    {
      title: 'MyClinicSoft Support',
      body: message.body.length > 120 ? `${message.body.slice(0, 117)}...` : message.body,
      url: `/messages?c=${conversation.id}`,
      tag: `message-${conversation.id}`,
    },
    tenantId
  ).catch((err) => console.error('Error sending support push:', err));

  return { ok: true, message: toSupportChatMessage(message) };
}

/**
 * The platform team writes the same message into many staff members' support threads: the admins
 * or all staff of the chosen clinics (every active clinic when none are chosen). In-app only:
 * each recipient sees it in Messages and can reply in their thread.
 */
export async function broadcastSupportMessage(opts: {
  agentEmail: string;
  body: string;
  audience: 'admins' | 'all-staff';
  tenantIds: string[];
}): Promise<{ ok: true; id: string; clinics: number; recipients: number } | { ok: false; error: string }> {
  const tenants = await activeClinicIds(opts.tenantIds, BROADCAST_MAX_CLINICS + 1);
  if (!tenants.length) return { ok: false, error: 'No active clinic matches.' };
  if (tenants.length > BROADCAST_MAX_CLINICS) return { ok: false, error: `One broadcast can reach ${BROADCAST_MAX_CLINICS} clinics. Choose clinics.` };

  // Everyone first, so an over-large audience is refused before anything is sent.
  const plan: { tenantId: string; userIds: string[] }[] = [];
  let total = 0;
  for (const tenantId of tenants) {
    const userIds = await resolveStaffAudience(tenantId, opts.audience === 'admins' ? { roles: ['admin', 'owner'] } : { allStaff: true });
    if (!userIds.length) continue;
    plan.push({ tenantId, userIds });
    total += userIds.length;
  }
  if (!total) return { ok: false, error: 'Nobody in those clinics matches.' };
  if (total > BROADCAST_MAX_RECIPIENTS) {
    return { ok: false, error: `That would reach ${total} people; one broadcast can reach ${BROADCAST_MAX_RECIPIENTS}. Choose fewer clinics or only admins.` };
  }

  // The console's record of what went out; its counts are filled in as each clinic is done.
  const broadcastId = await createSupportBroadcast({ body: opts.body, audience: opts.audience, tenantIds: opts.tenantIds, sentByEmail: opts.agentEmail });
  const preview = opts.body.length > 80 ? `${opts.body.slice(0, 77)}...` : opts.body;
  let clinics = 0;
  let recipients = 0;
  for (const { tenantId, userIds } of plan) {
    // One transaction per clinic: its threads, the messages and the running counts.
    const reached = await deliverBroadcastToClinic(broadcastId, tenantId, userIds, { body: opts.body, agentEmail: opts.agentEmail }, { clinics, recipients });
    await auditSupport(tenantId, opts.agentEmail, {
      action: 'create',
      description: `MyClinicSoft Support sent a broadcast to ${reached} ${opts.audience === 'admins' ? 'admin' : 'staff member'}${reached === 1 ? '' : 's'}: “${preview}”`,
      metadata: { broadcast: true, broadcastId, recipients: reached },
    });
    clinics++;
    recipients += reached;
  }

  return { ok: true, id: broadcastId, clinics, recipients };
}

/** Broadcasts sent, newest first, with the clinics they were sent to by name. */
export async function listSupportBroadcasts(limit = 30) {
  const rows = await listSupportBroadcastRows(limit);
  const names = await clinicNames(rows.flatMap((r) => r.tenantIds));
  return rows.map((r) => ({
    id: r.id,
    body: r.body,
    audience: r.audience,
    clinicNames: r.tenantIds.map((id) => names.get(id) ?? 'a removed clinic'),
    sentByEmail: r.sentByEmail,
    clinics: r.clinics ?? 0,
    recipients: r.recipients ?? 0,
    createdAt: new Date(r.createdAt).toISOString(),
  }));
}

// ── Platform console: changing what was sent ───────────────────────────────────

type ChangeResult = { ok: true; message: SupportChatMessage } | { ok: false; status: number; error: string };

/** A support message in this staff member's thread, with its thread and whether this agent wrote it. */
async function findSupportMessage(agentEmail: string, userId: string, messageId: string) {
  if (!isHexId(userId) || !isHexId(messageId)) return null;
  const conversation = await findSupportThread(userId);
  if (!conversation) return null;
  const message = await findSupportMessageRow(conversation, messageId);
  if (!message) return null;
  return { conversation, message, mine: message.supportAgentEmail === agentEmail };
}

/** An agent corrects their own message, within the same window staff have. */
export async function editSupportMessage(opts: { agentEmail: string; userId: string; messageId: string; body: string }): Promise<ChangeResult> {
  const found = await findSupportMessage(opts.agentEmail, opts.userId, opts.messageId);
  if (!found) return { ok: false, status: 404, error: 'Message not found' };
  const { conversation, mine } = found;
  let { message } = found;
  if (!mine) return { ok: false, status: 403, error: 'You can only edit your own messages' };
  if (!canEditMessage({ createdAt: message.createdAt.toISOString(), deleted: Boolean(message.deletedAt) })) {
    return { ok: false, status: 409, error: 'This message can no longer be edited' };
  }
  if (opts.body !== message.body) {
    message = await editMessageBody(message, opts.body);
    // That it changed, not what it said.
    await auditSupport(conversation.tenantId, opts.agentEmail, {
      action: 'update',
      resourceId: message.id,
      description: `MyClinicSoft Support edited a message${message.broadcastId ? ' from a broadcast' : ''}`,
      metadata: { conversationId: conversation.id, sentAt: message.createdAt.toISOString() },
    });
  }
  return { ok: true, message: toSupportChatMessage(message) };
}

/** An agent deletes their own message for everyone; the staff member sees "Message deleted". */
export async function deleteSupportMessage(opts: { agentEmail: string; userId: string; messageId: string }): Promise<ChangeResult> {
  const found = await findSupportMessage(opts.agentEmail, opts.userId, opts.messageId);
  if (!found) return { ok: false, status: 404, error: 'Message not found' };
  const { conversation, mine } = found;
  let { message } = found;
  if (!mine) return { ok: false, status: 403, error: 'You can only delete your own messages' };
  if (!message.deletedAt) {
    // Marked deleted with the preview, and not left as an unread badge for a message they can
    // no longer see.
    const result = await deleteMessageForEveryone(message, DELETED_MESSAGE_PREVIEW, { position: 0 });
    message = result.message;
    if (result.changed) {
      await auditSupport(conversation.tenantId, opts.agentEmail, {
        action: 'delete',
        resourceId: message.id,
        description: `MyClinicSoft Support deleted a message${message.broadcastId ? ' from a broadcast' : ''} for everyone`,
        metadata: { conversationId: conversation.id, sentAt: message.createdAt.toISOString() },
      });
    }
  }
  return { ok: true, message: toSupportChatMessage(message) };
}

