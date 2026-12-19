import 'server-only';

import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, like, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { likeText } from '@/lib/db/search';
import {
  notifications,
  platformAnnouncements,
  platformAnnouncementTenants,
  supportRequestReplies,
  supportRequests,
} from '@/lib/db/schema';

/**
 * Support requests (`support_requests` with `support_request_replies`) and the platform team's
 * announcements (`platform_announcements` with `platform_announcement_tenants`). Replaces
 * models/SupportRequest and PlatformAnnouncement.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);

export type SupportRequestRow = typeof supportRequests.$inferSelect;
export type SupportReplyRow = typeof supportRequestReplies.$inferSelect;
export type SupportStatus = NonNullable<SupportRequestRow['status']>;
export type SupportCategory = NonNullable<SupportRequestRow['category']>;
export type SupportReplyAuthor = SupportReplyRow['authorType'];
export type SupportSource = NonNullable<SupportRequestRow['source']>;

const OPEN: SupportStatus[] = ['open', 'in-progress'];
const DONE: SupportStatus[] = ['resolved', 'closed'];

/** Requests nobody on the platform team has answered since the requester last wrote. */
const awaitingPlatform = sql`${supportRequests.lastReplyBy} is distinct from 'platform'`;
const isOpen = inArray(supportRequests.status, OPEN);
/** Newest activity first, as the Mongo `{ lastActivityAt: -1, createdAt: -1 }` sort (missing last). */
const byActivity = [sql`${supportRequests.lastActivityAt} desc nulls last`, desc(supportRequests.createdAt)];

// Written out qualified: in a one-table select drizzle leaves column names bare, and a bare "id"
// inside the subquery would be the reply's own.
const replyCount = sql<number>`(select count(*) from support_request_replies r where r.support_request_id = support_requests.id)`.mapWith(Number);

/** Whose requests: a medical representative's (`userId`, and `tenantId` when their session has one). */
export interface SupportOwner {
  userId: string;
  tenantId?: string | null;
}

function ownedBy(owner: SupportOwner): SQL | undefined {
  return and(
    eq(supportRequests.userId, hex(owner.userId) ?? ''),
    owner.tenantId ? eq(supportRequests.tenantId, hex(owner.tenantId) ?? '') : undefined
  );
}

// ---------------------------------------------------------------------------------------------
// Requesters
// ---------------------------------------------------------------------------------------------

export async function createSupportRequest(
  input: {
    tenantId?: string | null;
    userId?: string | null;
    patientId?: string | null;
    email?: string | null;
    phone?: string | null;
    kind?: 'account-deletion';
    subject: string;
    category: SupportCategory;
    message: string;
    source: SupportSource;
  },
  db: DbOrTx = getDb()
): Promise<{ id: string; createdAt: Date }> {
  const id = newId();
  const now = new Date();
  await db.insert(supportRequests).values({
    id,
    tenantId: hex(input.tenantId),
    userId: hex(input.userId),
    patientId: hex(input.patientId),
    email: input.email || null,
    phone: input.phone || null,
    kind: input.kind ?? null,
    subject: input.subject,
    category: input.category,
    message: input.message,
    status: 'open',
    source: input.source,
    lastActivityAt: now,
    lastReplyBy: 'requester',
    createdAt: now,
    updatedAt: now,
  });
  return { id, createdAt: now };
}

export interface ClinicSupportListItem {
  id: string;
  subject: string;
  category: SupportCategory;
  status: SupportStatus;
  replies: number;
  lastReplyBy: SupportReplyAuthor | null;
  lastActivityAt: Date | null;
  createdAt: Date;
}

/** One clinic's requests, newest activity first. */
export async function clinicSupportRequests(tenantId: string, limit: number, db: DbOrTx = getDb()): Promise<ClinicSupportListItem[]> {
  const tid = hex(tenantId);
  if (!tid) return [];
  const rows = await db
    .select({
      id: supportRequests.id,
      subject: supportRequests.subject,
      category: supportRequests.category,
      status: supportRequests.status,
      replies: replyCount,
      lastReplyBy: supportRequests.lastReplyBy,
      lastActivityAt: supportRequests.lastActivityAt,
      createdAt: supportRequests.createdAt,
    })
    .from(supportRequests)
    .where(eq(supportRequests.tenantId, tid))
    .orderBy(...byActivity)
    .limit(limit);
  return rows.map((r) => ({ ...r, category: r.category ?? 'general', status: r.status ?? 'open' }));
}

/** A rep's requests with their replies, newest first: the shape the rep app reads (Mongo lean). */
export async function repSupportRequests(owner: SupportOwner, page: number, limit: number, db: DbOrTx = getDb()) {
  const where = ownedBy(owner);
  const [rows, [{ n }]] = await Promise.all([
    db
      .select({
        id: supportRequests.id,
        email: supportRequests.email,
        subject: supportRequests.subject,
        category: supportRequests.category,
        message: supportRequests.message,
        status: supportRequests.status,
        createdAt: supportRequests.createdAt,
        updatedAt: supportRequests.updatedAt,
      })
      .from(supportRequests)
      .where(where)
      .orderBy(desc(supportRequests.createdAt), desc(supportRequests.id))
      .offset((page - 1) * limit)
      .limit(limit),
    db.select({ n: count() }).from(supportRequests).where(where),
  ]);
  const replies = await repliesOf(rows.map((r) => r.id), db);
  return {
    total: n,
    rows: rows.map(({ id, ...r }) => ({
      _id: id,
      ...r,
      replies: (replies.get(id) ?? []).map((x) => ({
        _id: x.id,
        authorType: x.authorType,
        authorEmail: x.authorEmail,
        message: x.message,
        createdAt: x.createdAt,
      })),
    })),
  };
}

async function repliesOf(ids: string[], db: DbOrTx): Promise<Map<string, SupportReplyRow[]>> {
  const out = new Map<string, SupportReplyRow[]>();
  if (!ids.length) return out;
  const rows = await db
    .select()
    .from(supportRequestReplies)
    .where(inArray(supportRequestReplies.supportRequestId, ids))
    .orderBy(asc(supportRequestReplies.supportRequestId), asc(supportRequestReplies.position));
  for (const r of rows) {
    const list = out.get(r.supportRequestId) ?? [];
    list.push(r);
    out.set(r.supportRequestId, list);
  }
  return out;
}

export async function ownsSupportRequest(id: string, owner: SupportOwner, db: DbOrTx = getDb()): Promise<boolean> {
  const rid = hex(id);
  if (!rid) return false;
  const [row] = await db
    .select({ id: supportRequests.id })
    .from(supportRequests)
    .where(and(eq(supportRequests.id, rid), ownedBy(owner)))
    .limit(1);
  return !!row;
}

/** Requests not yet resolved or closed, for the rep app's home screen. */
export async function openSupportRequestCount(owner: SupportOwner, db: DbOrTx = getDb()): Promise<number> {
  const [{ n }] = await db.select({ n: count() }).from(supportRequests).where(and(ownedBy(owner), isOpen));
  return n;
}

/** The newest unfinished account-deletion request of a patient record or of a user. */
export async function openDeletionRequestOf(
  who: { patientId: string } | { userId: string },
  db: DbOrTx = getDb()
): Promise<{ id: string; status: SupportStatus; createdAt: Date } | null> {
  const key = 'patientId' in who ? eq(supportRequests.patientId, hex(who.patientId) ?? '') : eq(supportRequests.userId, hex(who.userId) ?? '');
  const [row] = await db
    .select({ id: supportRequests.id, status: supportRequests.status, createdAt: supportRequests.createdAt })
    .from(supportRequests)
    .where(and(key, eq(supportRequests.kind, 'account-deletion'), isOpen))
    .orderBy(desc(supportRequests.createdAt))
    .limit(1);
  return row ? { ...row, status: row.status ?? 'open' } : null;
}

// ---------------------------------------------------------------------------------------------
// Replies and status
// ---------------------------------------------------------------------------------------------

export type SupportTicketHead = Pick<SupportRequestRow, 'id' | 'status' | 'email' | 'subject' | 'tenantId' | 'userId' | 'source'>;

const headColumns = {
  id: supportRequests.id,
  status: supportRequests.status,
  email: supportRequests.email,
  subject: supportRequests.subject,
  tenantId: supportRequests.tenantId,
  userId: supportRequests.userId,
  source: supportRequests.source,
};

/**
 * Append a reply and set the request's status (chosen by `nextStatus` from the current one),
 * last activity and last author in one transaction. Null when the request isn't there (or isn't
 * the clinic's, given `tenantId`).
 */
export async function appendSupportReply(
  opts: {
    id: string;
    tenantId?: string;
    authorType: SupportReplyAuthor;
    authorEmail: string;
    message: string;
    nextStatus: (current: SupportStatus) => SupportStatus;
  },
  db: DbOrTx = getDb()
): Promise<{ ticket: SupportTicketHead; status: SupportStatus } | null> {
  const id = hex(opts.id);
  if (!id) return null;
  if (opts.tenantId !== undefined && !hex(opts.tenantId)) return null;
  return db.transaction(async (tx) => {
    const [ticket] = await tx
      .select(headColumns)
      .from(supportRequests)
      .where(and(eq(supportRequests.id, id), opts.tenantId !== undefined ? eq(supportRequests.tenantId, hex(opts.tenantId)!) : undefined))
      .for('update');
    if (!ticket) return null;
    const status = opts.nextStatus(ticket.status ?? 'open');
    const now = new Date();
    const [{ n }] = await tx.select({ n: count() }).from(supportRequestReplies).where(eq(supportRequestReplies.supportRequestId, id));
    await tx.insert(supportRequestReplies).values({
      id: newId(),
      supportRequestId: id,
      position: n,
      authorType: opts.authorType,
      authorEmail: opts.authorEmail,
      message: opts.message,
      createdAt: now,
    });
    await tx
      .update(supportRequests)
      .set({ status, lastActivityAt: now, lastReplyBy: opts.authorType, updatedAt: now })
      .where(eq(supportRequests.id, id));
    return { ticket, status };
  });
}

/** Set the status without a reply; returns the request as it was before, or null. */
export async function setSupportStatus(id: string, status: SupportStatus, db: DbOrTx = getDb()): Promise<SupportTicketHead | null> {
  const rid = hex(id);
  if (!rid) return null;
  return db.transaction(async (tx) => {
    const [before] = await tx.select(headColumns).from(supportRequests).where(eq(supportRequests.id, rid)).for('update');
    if (!before) return null;
    await tx.update(supportRequests).set({ status, updatedAt: new Date() }).where(eq(supportRequests.id, rid));
    return before;
  });
}

// ---------------------------------------------------------------------------------------------
// Platform console
// ---------------------------------------------------------------------------------------------

export type SupportQueueView = 'waiting' | 'open' | 'resolved' | 'all';

const VIEW_WHERE: Record<SupportQueueView, SQL | undefined> = {
  waiting: and(isOpen, awaitingPlatform),
  open: isOpen,
  resolved: inArray(supportRequests.status, DONE),
  all: undefined,
};

/** Open requests, and those of them waiting on the platform team. */
export async function supportRequestCounts(db: DbOrTx = getDb()): Promise<{ open: number; waiting: number }> {
  const [row] = await db
    .select({
      open: count(),
      waiting: sql<number>`count(*) filter (where ${awaitingPlatform})`.mapWith(Number),
    })
    .from(supportRequests)
    .where(isOpen);
  return { open: row?.open ?? 0, waiting: row?.waiting ?? 0 };
}

export async function waitingSupportRequestCount(db: DbOrTx = getDb()): Promise<number> {
  const [{ n }] = await db.select({ n: count() }).from(supportRequests).where(VIEW_WHERE.waiting);
  return n;
}

/** A clinic's latest requests, for its page in the console. */
export async function tenantSupportTickets(tenantId: string, limit: number, db: DbOrTx = getDb()) {
  const tid = hex(tenantId);
  if (!tid) return [];
  return db
    .select({
      id: supportRequests.id,
      subject: supportRequests.subject,
      status: supportRequests.status,
      lastActivityAt: supportRequests.lastActivityAt,
      createdAt: supportRequests.createdAt,
    })
    .from(supportRequests)
    .where(eq(supportRequests.tenantId, tid))
    .orderBy(desc(supportRequests.createdAt))
    .limit(limit);
}

/** Subject or email contains q, or q is a reference like SR-3F9A2C (the id's last 6 digits). */
function queueSearch(q: string): SQL | null {
  const term = q.trim();
  if (!term) return null;
  const ref = /^sr-?([0-9a-f]{6})$/i.exec(term);
  if (ref) return like(supportRequests.id, `%${ref[1].toLowerCase()}`);
  const pattern = likeText(term);
  return or(ilike(supportRequests.subject, pattern), ilike(supportRequests.email, pattern))!;
}

export type SupportQueueItem = Omit<SupportRequestRow, 'message' | 'updatedAt'> & { replies: number };

const queueColumns = {
  id: supportRequests.id,
  tenantId: supportRequests.tenantId,
  userId: supportRequests.userId,
  email: supportRequests.email,
  phone: supportRequests.phone,
  patientId: supportRequests.patientId,
  kind: supportRequests.kind,
  subject: supportRequests.subject,
  category: supportRequests.category,
  status: supportRequests.status,
  source: supportRequests.source,
  lastActivityAt: supportRequests.lastActivityAt,
  lastReplyBy: supportRequests.lastReplyBy,
  createdAt: supportRequests.createdAt,
  replies: replyCount,
};

export async function supportQueuePage(
  opts: { view: SupportQueueView; q?: string; offset: number; limit: number },
  db: DbOrTx = getDb()
): Promise<{ rows: SupportQueueItem[]; total: number }> {
  const where = and(VIEW_WHERE[opts.view], queueSearch(opts.q ?? '') ?? undefined);
  const [rows, [{ n }]] = await Promise.all([
    db
      .select(queueColumns)
      .from(supportRequests)
      .where(where)
      .orderBy(...byActivity)
      .offset(opts.offset)
      .limit(opts.limit),
    db.select({ n: count() }).from(supportRequests).where(where),
  ]);
  return { rows, total: n };
}

/** Every open request, for the queue's wait-time and category charts. */
export async function openSupportRequestsForStats(db: DbOrTx = getDb()) {
  return db
    .select({
      id: supportRequests.id,
      subject: supportRequests.subject,
      category: supportRequests.category,
      source: supportRequests.source,
      lastReplyBy: supportRequests.lastReplyBy,
      lastActivityAt: supportRequests.lastActivityAt,
      createdAt: supportRequests.createdAt,
    })
    .from(supportRequests)
    .where(isOpen);
}

/** Requests opened since `since`, each with the time of the platform team's first reply. */
export async function supportFirstReplies(since: Date, db: DbOrTx = getDb()): Promise<Array<{ createdAt: Date; firstReplyAt: Date | null }>> {
  return db
    .select({
      createdAt: supportRequests.createdAt,
      firstReplyAt: sql<Date | null>`(select min(r.created_at) from support_request_replies r
        where r.support_request_id = support_requests.id and r.author_type = 'platform')`.mapWith(
        (v: string | Date | null) => (v ? new Date(v) : null)
      ),
    })
    .from(supportRequests)
    .where(gte(supportRequests.createdAt, since));
}

/** One request with its replies in order; with `tenantId`, only if it is that clinic's. */
export async function supportTicket(
  id: string,
  tenantId?: string,
  db: DbOrTx = getDb()
): Promise<(SupportRequestRow & { thread: SupportReplyRow[] }) | null> {
  const rid = hex(id);
  if (!rid) return null;
  if (tenantId !== undefined && !hex(tenantId)) return null;
  const [row] = await db
    .select()
    .from(supportRequests)
    .where(and(eq(supportRequests.id, rid), tenantId !== undefined ? eq(supportRequests.tenantId, hex(tenantId)!) : undefined))
    .limit(1);
  if (!row) return null;
  const replies = await repliesOf([rid], db);
  return { ...row, thread: replies.get(rid) ?? [] };
}

// ---------------------------------------------------------------------------------------------
// Announcements
// ---------------------------------------------------------------------------------------------

export type AnnouncementRecord = typeof platformAnnouncements.$inferSelect & { tenantIds: string[] };

export async function createAnnouncement(
  a: {
    title: string;
    message: string;
    priority: 'normal' | 'high' | 'urgent';
    audience: 'admins' | 'all-staff';
    tenantIds: string[];
    actionUrl?: string;
    sentByEmail: string;
  },
  db: DbOrTx = getDb()
): Promise<string> {
  const id = newId();
  const tenantIds = [...new Set(a.tenantIds.map(hex).filter((t): t is string => !!t))];
  await db.transaction(async (tx) => {
    await tx.insert(platformAnnouncements).values({
      id,
      title: a.title,
      message: a.message,
      priority: a.priority,
      audience: a.audience,
      actionUrl: a.actionUrl ?? null,
      sentByEmail: a.sentByEmail,
      clinics: 0,
      recipients: 0,
    });
    if (tenantIds.length) {
      await tx.insert(platformAnnouncementTenants).values(tenantIds.map((tenantId) => ({ platformAnnouncementId: id, tenantId })));
    }
  });
  return id;
}

export async function setAnnouncementReach(id: string, clinics: number, recipients: number, db: DbOrTx = getDb()): Promise<void> {
  await db.update(platformAnnouncements).set({ clinics, recipients }).where(eq(platformAnnouncements.id, id));
}

/** The newest announcements with the clinics each named (empty: every active clinic). */
export async function recentAnnouncements(limit: number, db: DbOrTx = getDb()): Promise<AnnouncementRecord[]> {
  const rows = await db.select().from(platformAnnouncements).orderBy(desc(platformAnnouncements.createdAt)).limit(limit);
  if (!rows.length) return [];
  const links = await db
    .select()
    .from(platformAnnouncementTenants)
    .where(
      inArray(
        platformAnnouncementTenants.platformAnnouncementId,
        rows.map((r) => r.id)
      )
    );
  const byId = new Map<string, string[]>();
  for (const l of links) byId.set(l.platformAnnouncementId, [...(byId.get(l.platformAnnouncementId) ?? []), l.tenantId]);
  return rows.map((r) => ({ ...r, tenantIds: byId.get(r.id) ?? [] }));
}

/** Announcements sent since `since`: how many, how many people they reached, and their ids. */
export async function announcementWindow(since: Date, db: DbOrTx = getDb()): Promise<{ sent: number; reached: number; ids: string[] }> {
  const rows = await db
    .select({ id: platformAnnouncements.id, recipients: platformAnnouncements.recipients })
    .from(platformAnnouncements)
    .where(gte(platformAnnouncements.createdAt, since));
  return { sent: rows.length, reached: rows.reduce((s, r) => s + (r.recipients ?? 0), 0), ids: rows.map((r) => r.id) };
}

/** Per announcement: notifications delivered for it and how many were opened. */
export async function announcementReadCounts(ids: string[], db: DbOrTx = getDb()): Promise<Map<string, { total: number; read: number }>> {
  const out = new Map<string, { total: number; read: number }>();
  if (!ids.length) return out;
  const key = sql<string>`(${notifications.metadata}->>'announcementId')`;
  // Uses the partial (metadata->>'announcementId', read) index.
  const rows = await db
    .select({
      id: key,
      total: count(),
      read: sql<number>`count(*) filter (where ${notifications.read})`.mapWith(Number),
    })
    .from(notifications)
    .where(and(sql`${notifications.metadata} ? 'announcementId'`, inArray(key, ids), isNotNull(notifications.metadata)))
    .groupBy(key);
  for (const r of rows) out.set(r.id, { total: r.total, read: r.read });
  return out;
}
