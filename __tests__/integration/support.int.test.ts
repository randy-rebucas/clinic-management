import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, asc, eq, isNull } from 'drizzle-orm';

// Work handed to after() runs inline here.
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => unknown) => fn(),
}));
vi.mock('@/lib/push-notifications', () => ({ sendPushToUser: vi.fn(async () => {}), sendPushToUserDevices: vi.fn(async () => ({ sent: true })) }));
vi.mock('@/lib/email', () => ({ sendEmail: vi.fn(async () => ({ success: true })), escapeHtml: (s: string) => s }));

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { notifications, platformAnnouncementTenants, roles, supportRequestReplies, supportRequests, tenants, users } from '@/lib/db/schema';
import {
  announcementReadCounts,
  announcementWindow,
  appendSupportReply,
  clinicSupportRequests,
  createAnnouncement,
  createSupportRequest,
  openDeletionRequestOf,
  openSupportRequestCount,
  ownsSupportRequest,
  recentAnnouncements,
  repSupportRequests,
  setAnnouncementReach,
  setSupportStatus,
  supportFirstReplies,
  supportRequestCounts,
  supportTicket,
  waitingSupportRequestCount,
} from '@/lib/data/support';
import { addSupportReply } from '@/lib/support';
import { loadAnnouncements, loadSupportQueue, loadSupportTicket, supportReference } from '@/lib/platform-console';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: `${subdomain} clinic`, subdomain, email: `${subdomain}@clinic.ph` });
  return id;
}

async function user(tenantId: string | null, roleName: string, name: string) {
  let [role] = await db()
    .select()
    .from(roles)
    .where(and(tenantId ? eq(roles.tenantId, tenantId) : isNull(roles.tenantId), eq(roles.name, roleName as any)));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: roleName as any, displayName: roleName, tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name, email: `${name.toLowerCase().replace(/\W/g, '')}@x.dev`, password: 'x' });
  return id;
}

const clinicRequest = (tenantId: string, userId: string, subject: string) =>
  createSupportRequest({ tenantId, userId, email: 'admin@clinic.ph', subject, category: 'technical', message: 'It broke.', source: 'clinic' });

beforeEach(resetDb);
afterAll(closeDb);

describe('support requests', () => {
  it('replies keep their order, move the status, and notify the clinic requester', async () => {
    const t = await tenant('alpha');
    const admin = await user(t, 'admin', 'Ana');
    const { id } = await clinicRequest(t, admin, 'Cannot print');

    expect((await clinicSupportRequests(t, 10)).map((r) => [r.id, r.replies, r.status, r.lastReplyBy])).toEqual([[id, 0, 'open', 'requester']]);

    expect(await addSupportReply({ id, authorType: 'platform', authorEmail: 'ops@x.dev', message: 'Try again.' })).toEqual({ status: 'in-progress' });
    const [note] = await db().select().from(notifications).where(eq(notifications.userId, admin));
    expect(note).toMatchObject({ tenantId: t, type: 'support', actionUrl: `/admin/support/${id}` });
    expect(note.metadata).toMatchObject({ supportRequestId: id });

    // Another clinic can't reply to it.
    const other = await tenant('beta');
    expect(await addSupportReply({ id, authorType: 'requester', authorEmail: 'x@y.z', message: 'Hi', tenantId: other })).toBeNull();

    expect(await addSupportReply({ id, authorType: 'requester', authorEmail: 'admin@clinic.ph', message: 'Still broken', tenantId: t })).toEqual({
      status: 'in-progress',
    });
    expect(await setSupportStatus(id, 'resolved')).toMatchObject({ id, status: 'in-progress', subject: 'Cannot print' });
    expect(await addSupportReply({ id, authorType: 'requester', authorEmail: 'admin@clinic.ph', message: 'Again', tenantId: t })).toEqual({ status: 'open' });
    expect(await addSupportReply({ id, authorType: 'platform', authorEmail: 'ops@x.dev', message: 'Done', status: 'resolved' })).toEqual({ status: 'resolved' });

    const ticket = await supportTicket(id, t);
    expect(ticket!.thread.map((r) => [r.position, r.authorType, r.message])).toEqual([
      [0, 'platform', 'Try again.'],
      [1, 'requester', 'Still broken'],
      [2, 'requester', 'Again'],
      [3, 'platform', 'Done'],
    ]);
    expect(ticket).toMatchObject({ status: 'resolved', lastReplyBy: 'platform' });
    expect(await supportTicket(id, other)).toBeNull();
    expect(await supportTicket('nope')).toBeNull();

    const detail = await loadSupportTicket(id);
    expect(detail).toMatchObject({ reference: supportReference(id), clinic: { id: t, name: 'alpha clinic' }, replies: 4, source: 'clinic' });
    expect(detail!.thread.map((m) => m.authorType)).toEqual(['requester', 'platform', 'requester', 'requester', 'platform']);
  });

  it('gives replies written at once distinct positions', async () => {
    const t = await tenant('alpha');
    const { id } = await clinicRequest(t, await user(t, 'admin', 'Ana'), 'Race');
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        appendSupportReply({ id, authorType: 'requester', authorEmail: 'a@b.c', message: `m${i}`, nextStatus: (s) => s })
      )
    );
    const rows = await db().select().from(supportRequestReplies).where(eq(supportRequestReplies.supportRequestId, id)).orderBy(asc(supportRequestReplies.position));
    expect(rows.map((r) => r.position)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('serves the rep app its own requests, counts and deletion request', async () => {
    const rep = await user(null, 'medical-representative', 'Rita Rep');
    const otherRep = await user(null, 'medical-representative', 'Otto Rep');
    const a = await createSupportRequest({ userId: rep, email: 'rita@x.dev', subject: 'Login', category: 'account', message: 'Cannot sign in', source: 'medical-rep' });
    await appendSupportReply({ id: a.id, authorType: 'platform', authorEmail: 'ops@x.dev', message: 'Reset it', nextStatus: () => 'in-progress' });
    const del = await createSupportRequest({
      userId: rep,
      email: 'rita@x.dev',
      kind: 'account-deletion',
      subject: 'Delete me',
      category: 'account',
      message: 'Please',
      source: 'medical-rep',
    });
    await createSupportRequest({ userId: otherRep, email: 'otto@x.dev', subject: 'Other', category: 'general', message: 'x', source: 'medical-rep' });

    const page = await repSupportRequests({ userId: rep }, 1, 20);
    expect(page.total).toBe(2);
    const login = page.rows.find((r) => r._id === a.id)!;
    expect(login).toMatchObject({ email: 'rita@x.dev', subject: 'Login', status: 'in-progress', category: 'account' });
    expect(login.replies).toEqual([expect.objectContaining({ authorType: 'platform', message: 'Reset it', _id: expect.any(String) })]);
    expect((await repSupportRequests({ userId: rep }, 2, 1)).rows).toHaveLength(1);

    expect(await ownsSupportRequest(a.id, { userId: rep })).toBe(true);
    expect(await ownsSupportRequest(a.id, { userId: otherRep })).toBe(false);
    expect(await openSupportRequestCount({ userId: rep })).toBe(2);

    expect(await openDeletionRequestOf({ userId: rep })).toMatchObject({ id: del.id, status: 'open' });
    await setSupportStatus(del.id, 'closed');
    expect(await openDeletionRequestOf({ userId: rep })).toBeNull();

    const patientId = newId();
    const p = await createSupportRequest({
      patientId,
      phone: '+639171234567',
      kind: 'account-deletion',
      subject: 'Delete',
      category: 'account',
      message: 'x',
      source: 'patient',
    });
    expect(await openDeletionRequestOf({ patientId })).toMatchObject({ id: p.id });
    const [row] = await db().select().from(supportRequests).where(eq(supportRequests.id, p.id));
    expect(row).toMatchObject({ email: null, phone: '+639171234567', userId: null, tenantId: null });
  });

  it('builds the platform queue: views, counts, search by subject, email or reference, and stats', async () => {
    const t = await tenant('alpha');
    const admin = await user(t, 'admin', 'Ana');
    const waiting = await clinicRequest(t, admin, 'Printer jam');
    const answered = await clinicRequest(t, admin, 'Billing question');
    const done = await clinicRequest(t, admin, 'Old thing');
    await appendSupportReply({ id: answered.id, authorType: 'platform', authorEmail: 'ops@x.dev', message: 'Answer', nextStatus: () => 'in-progress' });
    await setSupportStatus(done.id, 'resolved');
    const patient = await createSupportRequest({ patientId: newId(), email: 'pat@x.dev', subject: 'App help', category: 'general', message: 'x', source: 'patient' });

    expect(await supportRequestCounts()).toEqual({ open: 3, waiting: 2 });
    expect(await waitingSupportRequestCount()).toBe(2);

    const q = await loadSupportQueue({ view: 'waiting' });
    expect(q.rows.map((r) => r.id).sort()).toEqual([waiting.id, patient.id].sort());
    expect(q.counts).toEqual({ waiting: 2, open: 3 });
    expect(q.rows.find((r) => r.id === patient.id)).toMatchObject({ clinic: null, source: 'patient', email: 'pat@x.dev' });
    // Newest activity first: the patient's request, then the answered one (its reply), then the waiting one.
    expect((await loadSupportQueue({ view: 'open' })).rows.map((r) => r.id)).toEqual([patient.id, answered.id, waiting.id]);
    expect((await loadSupportQueue({ view: 'resolved' })).rows.map((r) => r.id)).toEqual([done.id]);
    expect((await loadSupportQueue({ view: 'open' })).rows.map((r) => r.replies)).toEqual([0, 1, 0]);
    expect((await clinicSupportRequests(t, 10)).find((r) => r.id === answered.id)!.replies).toBe(1);
    expect((await loadSupportQueue({ view: 'all' })).total).toBe(4);

    expect((await loadSupportQueue({ view: 'all', q: 'printer' })).rows.map((r) => r.id)).toEqual([waiting.id]);
    expect((await loadSupportQueue({ view: 'all', q: 'PAT@x' })).rows.map((r) => r.id)).toEqual([patient.id]);
    expect((await loadSupportQueue({ view: 'all', q: supportReference(done.id) })).rows.map((r) => r.id)).toEqual([done.id]);
    expect((await loadSupportQueue({ view: 'all', q: '100%' })).total).toBe(0);

    const stats = q.stats;
    expect(stats.waitAges.reduce((a, b) => a + b, 0)).toBe(2);
    expect(stats.openBySource).toEqual({ clinic: 2, rep: 0, patient: 1 });
    expect(stats.firstReply).toMatchObject({ answered: 1, unanswered: 3 });
    expect(stats.openedByWeek.at(-1)!.count).toBe(4);

    const first = await supportFirstReplies(new Date(Date.now() - 60_000));
    expect(first.filter((r) => r.firstReplyAt instanceof Date)).toHaveLength(1);
  });
});

describe('platform announcements', () => {
  it('records named clinics, reach and read counts', async () => {
    const a = await tenant('alpha');
    const b = await tenant('beta');
    const gone = await tenant('gamma');
    const u1 = await user(a, 'admin', 'Ana');
    const u2 = await user(b, 'admin', 'Ben');
    const everyone = await createAnnouncement({ title: 'All', message: 'm', priority: 'normal', audience: 'all-staff', tenantIds: [], sentByEmail: 'ops@x.dev' });
    const named = await createAnnouncement({
      title: 'Named',
      message: 'm',
      priority: 'high',
      audience: 'admins',
      tenantIds: [a, b.toUpperCase(), a, gone],
      actionUrl: '/admin/subscription',
      sentByEmail: 'ops@x.dev',
    });
    await setAnnouncementReach(named, 2, 2);

    const note = (userId: string, tenantId: string, read: boolean) =>
      db()
        .insert(notifications)
        .values({ id: newId(), tenantId, userId, type: 'announcement', title: 'Named', message: 'm', read, metadata: { platformAnnouncement: true, announcementId: named } });
    await note(u1, a, true);
    await note(u2, b, false);

    expect(await announcementReadCounts([named, everyone])).toEqual(new Map([[named, { total: 2, read: 1 }]]));
    expect(await announcementWindow(new Date(Date.now() - 60_000))).toMatchObject({ sent: 2, reached: 2 });

    // Removing a clinic drops its link.
    await db().delete(tenants).where(eq(tenants.id, gone));
    const links = await db().select().from(platformAnnouncementTenants).where(and(eq(platformAnnouncementTenants.platformAnnouncementId, named)));
    expect(links.map((l) => l.tenantId).sort()).toEqual([a, b].sort());

    const recent = await recentAnnouncements(10);
    expect(recent.find((r) => r.id === named)!.tenantIds.sort()).toEqual([a, b].sort());
    expect(recent.find((r) => r.id === everyone)!.tenantIds).toEqual([]);

    const page = await loadAnnouncements();
    expect(page.window).toEqual({ sent: 2, reached: 2, read: 1, tracked: 2 });
    const row = page.rows.find((r) => r.id === named)!;
    expect(row).toMatchObject({ clinics: 2, recipients: 2, read: 1, priority: 'high', actionUrl: '/admin/subscription' });
    expect(row.clinicNames.sort()).toEqual(['alpha clinic', 'beta clinic']);
    expect(page.rows.find((r) => r.id === everyone)).toMatchObject({ read: null, clinicNames: [] });
  });
});
