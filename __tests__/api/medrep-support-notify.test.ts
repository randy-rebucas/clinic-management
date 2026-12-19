import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
// Route work handed to after() runs inline: there is no request scope in unit tests.
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => fn() }));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/email', () => ({ sendEmail: vi.fn().mockResolvedValue({ success: true }), escapeHtml: (s: string) => s }));
vi.mock('@/lib/platform-auth', () => ({ platformAdminEmails: () => ['ops@myclinicsoft.test'] }));
vi.mock('@/lib/notify', () => ({ notifyStaff: vi.fn() }));
vi.mock('@/lib/push-notifications', () => ({ sendPushToUserDevices: vi.fn().mockResolvedValue({ sent: true }) }));
vi.mock('@/lib/data/reps', () => ({ repPushEnabledForUser: vi.fn() }));
vi.mock('@/lib/data/support', () => ({ appendSupportReply: vi.fn(), createSupportRequest: vi.fn() }));
vi.mock('@/app/api/medical-representatives/_lib/rep-session', () => ({
  requireRepSession: vi.fn(),
  isRepSessionError: () => false,
  repOwner: (rep: any) => ({ userId: rep.session.userId, tenantId: null }),
}));

import { appendSupportReply, createSupportRequest } from '@/lib/data/support';
import { repPushEnabledForUser } from '@/lib/data/reps';
import { notifyStaff } from '@/lib/notify';
import { sendPushToUserDevices } from '@/lib/push-notifications';
import { sendEmail } from '@/lib/email';
import { requireRepSession } from '@/app/api/medical-representatives/_lib/rep-session';
import { addSupportReply, notifyRequesterInApp } from '@/lib/support';
import { POST as createRequest } from '@/app/api/medical-representatives/support/route';

const ID = '507f1f77bcf86cd799439055';
const TENANT = '507f1f77bcf86cd799439011';
const USER = '507f1f77bcf86cd799439044';

const ticket = (t: Record<string, unknown>) =>
  vi.mocked(appendSupportReply).mockImplementation(async (opts) => ({
    ticket: { id: ID, tenantId: null, userId: null, source: null, ...t } as any,
    status: opts.nextStatus(t.status as any),
  }));
const repProfile = (p: { notificationsEnabled: boolean } | null) =>
  vi.mocked(repPushEnabledForUser).mockResolvedValue(p ? p.notificationsEnabled : null);

describe('support notifications to medical reps', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(notifyStaff).mockResolvedValue({ recipients: 1, batchId: 'b1', notificationIds: ['n1'] });
    repProfile({ notificationsEnabled: true });
  });

  it('a reply to a rep request pushes to the app’s Support screen, not the staff push', async () => {
    ticket({ status: 'open', email: 'rep@pharma.test', subject: 'Login', userId: USER, source: 'medical-rep' });
    await addSupportReply({ id: ID, authorType: 'platform', authorEmail: 'ops@myclinicsoft.test', message: 'Fixed.' });
    await vi.waitFor(() => expect(sendPushToUserDevices).toHaveBeenCalled());

    expect(notifyStaff).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: null,
        audience: { userIds: [USER] },
        type: 'support',
        push: false,
        // The rep inbox record: routed by kind/screen/id, bounded by expiresAt
        metadata: { supportRequestId: ID, kind: 'support', screen: 'support', id: ID },
        expiresAt: expect.any(Date),
      })
    );
    const expiresAt = vi.mocked(notifyStaff).mock.calls[0][0].expiresAt!;
    expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(89 * 24 * 3600 * 1000);
    expect(sendPushToUserDevices).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({ title: 'Support replied: Login', body: 'Fixed.', tag: 'notification-b1', priority: 'high', data: { screen: 'support', id: ID, notificationId: 'n1' } }),
      { honorQuietHours: true }
    );
    expect(vi.mocked(repPushEnabledForUser).mock.calls[0][0]).toBe(USER);
  });

  it('“resolved” (and older requests with no source and no clinic) take the same route', async () => {
    await notifyRequesterInApp({ userId: USER }, ID, 'Resolved: Login', 'Marked resolved.');
    await vi.waitFor(() => expect(sendPushToUserDevices).toHaveBeenCalled());
    expect(vi.mocked(sendPushToUserDevices).mock.calls[0][1].data).toEqual({ screen: 'support', id: ID, notificationId: 'n1' });
  });

  it('skips the push for a rep who switched notifications off, but keeps the in-app notification', async () => {
    repProfile({ notificationsEnabled: false });
    await notifyRequesterInApp({ userId: USER, source: 'medical-rep' }, ID, 'Resolved: Login', 'Marked resolved.');
    await vi.waitFor(() => expect(repPushEnabledForUser).toHaveBeenCalled());
    expect(notifyStaff).toHaveBeenCalledTimes(1);
    expect(sendPushToUserDevices).not.toHaveBeenCalled();
  });

  it('pushes nothing when the in-app notification reached no one', async () => {
    vi.mocked(notifyStaff).mockResolvedValue({ recipients: 0, batchId: 'b0', notificationIds: [] });
    await notifyRequesterInApp({ userId: USER, source: 'medical-rep' }, ID, 'Resolved: Login', 'Marked resolved.');
    expect(repPushEnabledForUser).not.toHaveBeenCalled();
    expect(sendPushToUserDevices).not.toHaveBeenCalled();
  });

  it('clinic staff keep the staff push (no push:false, no rep push)', async () => {
    await notifyRequesterInApp({ userId: USER, tenantId: TENANT, source: 'clinic' }, ID, 'Resolved: Print', 'Marked resolved.');
    const opts = vi.mocked(notifyStaff).mock.calls[0][0];
    expect(opts).toMatchObject({ tenantId: TENANT, actionUrl: `/admin/support/${ID}`, metadata: { supportRequestId: ID } });
    expect(opts).not.toHaveProperty('push');
    expect(opts).not.toHaveProperty('expiresAt');
    expect(sendPushToUserDevices).not.toHaveBeenCalled();
  });
});

describe('POST /api/medical-representatives/support', () => {
  const REQ_ID = '507f1f77bcf86cd7994390ab';
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireRepSession).mockResolvedValue({ ownerFilter: { userId: String(USER) }, session: { email: 'rep@pharma.test', userId: USER } } as any);
    vi.mocked(createSupportRequest).mockResolvedValue({ id: REQ_ID, createdAt: new Date() });
  });

  it('answers the same short reference as emails and the console, and tells the platform team list', async () => {
    const res = await createRequest(
      new NextRequest('http://x/api/medical-representatives/support', {
        method: 'POST',
        body: JSON.stringify({ subject: 'Cannot book', message: 'The slot list is empty.', category: 'technical' }),
      })
    );
    expect(res.status).toBe(200);
    expect((await res.json()).reference).toBe('SR-4390AB');
    expect(vi.mocked(createSupportRequest).mock.calls[0][0]).toMatchObject({ userId: USER, tenantId: null, source: 'medical-rep', category: 'technical' });
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalled());
    const mail = vi.mocked(sendEmail).mock.calls[0][0] as any;
    expect(mail.to).toEqual(['ops@myclinicsoft.test']);
    expect(mail.subject).toBe('New support request SR-4390AB: Cannot book');
  });
});
