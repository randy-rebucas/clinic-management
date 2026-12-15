import { describe, it, expect, beforeEach, vi } from 'vitest';
import { newId } from '@/lib/db/ids';
import { NextRequest, NextResponse } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/audit', () => ({ createAuditLog: vi.fn() }));
vi.mock('@/lib/api/tenant-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(),
}));
vi.mock('@/app/lib/auth-helpers', () => ({
  refuseAccess: vi.fn(async () => NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })),
  requirePermission: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/notify', () => ({
  STAFF_SENDER_ROLES: ['admin', 'owner', 'doctor'],
  MAX_STAFF_RECIPIENTS: 500,
  notifyStaff: vi.fn().mockResolvedValue({ recipients: 3, batchId: 'b1' }),
  notifyPatients: vi.fn().mockResolvedValue({ recipients: 1, batchId: 'b2', messageIds: ['m1'] }),
}));
vi.mock('@/lib/data/users', () => ({ userNames: vi.fn() }));
vi.mock('@/lib/data/notifications', () => ({ clinicPatientActive: vi.fn(), listPatientMessages: vi.fn() }));
vi.mock('@/app/api/notifications/_lib/scope', () => ({ requireNotificationScope: vi.fn(), isNotificationScopeError: vi.fn() }));
vi.mock('@/lib/platform-auth', () => ({ requirePlatformApi: vi.fn(), isPlatformError: (v: unknown) => v instanceof NextResponse }));
vi.mock('@/lib/data/chat', () => ({ activeClinicIds: vi.fn() }));
vi.mock('@/lib/data/support', () => ({
  createAnnouncement: vi.fn().mockResolvedValue('a1'),
  setAnnouncementReach: vi.fn().mockResolvedValue(undefined),
}));

import { requireTenantSession } from '@/lib/api/tenant-session';
import { requirePlatformApi } from '@/lib/platform-auth';
import { notifyStaff, notifyPatients } from '@/lib/notify';
import { userNames } from '@/lib/data/users';
import { clinicPatientActive } from '@/lib/data/notifications';
import { activeClinicIds } from '@/lib/data/chat';
import { createAnnouncement, setAnnouncementReach } from '@/lib/data/support';
import { POST as sendStaff } from '@/app/api/notifications/route';
import { POST as messagePatient } from '@/app/api/patients/[id]/messages/route';
import { POST as platformSend } from '@/app/api/platform/notifications/route';

const TENANT = '507f1f77bcf86cd799439011';
const PATIENT = '507f1f77bcf86cd799439033';
const USER = '507f1f77bcf86cd799439044';

const lean = (v: unknown) => ({ select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(v) }) });
const json = (url: string, body: unknown) => new NextRequest(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

function signedInAs(role: string) {
  vi.mocked(requireTenantSession).mockResolvedValue({
    session: { userId: USER, email: 'me@clinic.test', role } as any,
    tenantId: TENANT,
  });
}

describe('staff → staff notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(userNames).mockResolvedValue(new Map([[USER, 'Ana Reyes']]));
  });

  it('lets a doctor notify colleagues, naming them as the sender and leaving them out', async () => {
    signedInAs('doctor');
    const res = await sendStaff(json('http://x/api/notifications', { roles: ['nurse'], title: 'Room 2', message: 'Needs cleaning' }));
    expect(res.status).toBe(201);
    expect(notifyStaff).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        type: 'message',
        audience: expect.objectContaining({ roles: ['nurse'] }),
        sender: { kind: 'staff', userId: USER, name: 'Ana Reyes' },
        excludeUserId: USER,
      })
    );
  });

  it('refuses nurses and receptionists', async () => {
    for (const role of ['nurse', 'receptionist']) {
      signedInAs(role);
      const res = await sendStaff(json('http://x/api/notifications', { allStaff: true, title: 't', message: 'm' }));
      expect(res.status).toBe(403);
    }
    expect(notifyStaff).not.toHaveBeenCalled();
  });

  it('needs at least one recipient', async () => {
    signedInAs('admin');
    const res = await sendStaff(json('http://x/api/notifications', { title: 't', message: 'm' }));
    expect(res.status).toBe(400);
  });
});

describe('doctor → patient messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(userNames).mockResolvedValue(new Map([[USER, 'Ana Reyes']]));
    vi.mocked(clinicPatientActive).mockResolvedValue(true);
  });
  const params = { params: Promise.resolve({ id: PATIENT }) };

  it('sends from the doctor, by name, to a patient of this clinic', async () => {
    signedInAs('doctor');
    const res = await messagePatient(json(`http://x/api/patients/${PATIENT}/messages`, { title: 'Follow-up', message: 'Come in fasting.' }), params);
    expect(res.status).toBe(201);
    expect(notifyPatients).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, patientIds: [PATIENT], sender: expect.objectContaining({ kind: 'staff', name: 'Dr. Ana Reyes' }) })
    );
    expect(clinicPatientActive).toHaveBeenCalledWith(TENANT, PATIENT);
  });

  it('refuses receptionists, unknown patients and inactive records', async () => {
    signedInAs('receptionist');
    expect((await messagePatient(json('http://x', { title: 't', message: 'm' }), params)).status).toBe(403);

    signedInAs('doctor');
    vi.mocked(clinicPatientActive).mockResolvedValue(null);
    expect((await messagePatient(json('http://x', { title: 't', message: 'm' }), params)).status).toBe(404);

    vi.mocked(clinicPatientActive).mockResolvedValue(false);
    expect((await messagePatient(json('http://x', { title: 't', message: 'm' }), params)).status).toBe(409);
    expect(notifyPatients).not.toHaveBeenCalled();
  });
});

describe('platform → clinic announcements', () => {
  beforeEach(() => vi.clearAllMocks());

  it('needs a platform session', async () => {
    vi.mocked(requirePlatformApi).mockResolvedValue(NextResponse.json({ success: false }, { status: 401 }));
    const res = await platformSend(json('http://x', { title: 't', message: 'm', audience: 'admins' }));
    expect(res.status).toBe(401);
  });

  it('notifies the admins of every active clinic as MyClinicSoft', async () => {
    vi.mocked(requirePlatformApi).mockResolvedValue({ email: 'ops@myclinicsoft.test' });
    vi.mocked(activeClinicIds).mockResolvedValue([TENANT, String(newId())]);
    const res = await platformSend(json('http://x', { title: 'Maintenance', message: 'Sunday 2am', audience: 'admins' }));
    expect(res.status).toBe(201);
    expect((await res.json()).data).toMatchObject({ clinics: 2, recipients: 6 });
    expect(notifyStaff).toHaveBeenCalledTimes(2);
    expect(notifyStaff).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'announcement', audience: { roles: ['admin', 'owner'] }, sender: { kind: 'platform', name: 'MyClinicSoft' } })
    );
    expect(vi.mocked(activeClinicIds).mock.calls[0][0]).toEqual([]);
    expect(createAnnouncement).toHaveBeenCalledWith(expect.objectContaining({ audience: 'admins', tenantIds: [], sentByEmail: 'ops@myclinicsoft.test' }));
    // Each notification carries the announcement's id (read counts), and the record gets the totals.
    expect(notifyStaff).toHaveBeenCalledWith(expect.objectContaining({ metadata: { platformAnnouncement: true, announcementId: 'a1' } }));
    expect(setAnnouncementReach).toHaveBeenCalledWith('a1', 2, 6);
  });
});
