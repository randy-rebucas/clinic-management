import { describe, it, expect, beforeEach, vi } from 'vitest';
// Route work handed to after() runs inline: there is no request scope in unit tests.
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => fn() }));
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/logger', () => ({ default: { error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/audit', () => ({ recordPatientRefused: vi.fn(), createAuditLog: vi.fn() }));
vi.mock('@/app/lib/patient-auth', async () => {
  const { NextResponse } = await import('next/server');
  return {
    verifyPatientAuth: vi.fn(),
    patientAuthError: () => NextResponse.json({ success: false, error: 'Not authenticated. Please login.' }, { status: 401 }),
  };
});
vi.mock('@/lib/emcr/activation', () => ({ requireActiveEmcr: vi.fn(async () => null) }));
vi.mock('@/lib/tenant', () => ({ getTenantContext: vi.fn(async () => ({ tenantId: null })) }));
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('@/lib/clinic-timezone', () => ({ getTenantTimezone: vi.fn(async () => 'Asia/Manila') }));
vi.mock('@/lib/automations/shared', () => ({
  automationEnabled: (settings: any, key: string) => settings?.automationSettings?.[key] !== false,
}));
vi.mock('@/lib/data/patient-auth', () => ({ getSignInPatient: vi.fn(), loginGroupRecords: vi.fn(async () => []) }));
vi.mock('@/lib/data/tenants', () => ({ clinicDisplayNames: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, 'Sunrise Clinic']))) }));
vi.mock('@/lib/data/waitlist', () => ({ upsertWaitingEntry: vi.fn() }));
vi.mock('@/lib/data/patient-app-schedule', () => ({
  activeDoctorById: vi.fn(),
  patientWaitlist: vi.fn(),
  removeWaitlistEntry: vi.fn(),
  waitingEntriesOf: vi.fn(),
  waitlistEntryDoc: vi.fn(),
}));

import { verifyPatientAuth } from '@/app/lib/patient-auth';
import { createAuditLog } from '@/lib/audit';
import { requireActiveEmcr } from '@/lib/emcr/activation';
import { getSettings } from '@/lib/settings';
import { getSignInPatient } from '@/lib/data/patient-auth';
import { upsertWaitingEntry as addToWaitlist } from '@/lib/data/waitlist';
import {
  activeDoctorById,
  patientWaitlist,
  removeWaitlistEntry,
  waitingEntriesOf,
  waitlistEntryDoc,
} from '@/lib/data/patient-app-schedule';
import { GET, POST } from '@/app/api/patients/me/waitlist/route';
import { DELETE } from '@/app/api/patients/me/waitlist/[id]/route';
import { isLapsed } from '@/app/api/patients/me/waitlist/_lib/waitlist-view';

const PATIENT_ID = '507f1f77bcf86cd799439033';
const TENANT_A = '507f1f77bcf86cd799439011';
const TENANT_B = '507f1f77bcf86cd799439022';
const DOCTOR_ID = '507f1f77bcf86cd799439066';
const ENTRY_ID = '507f1f77bcf86cd799439077';
const DAY = 24 * 60 * 60 * 1000;

const ymd = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

const entryRow = (over: Record<string, unknown> = {}): Record<string, any> => ({
  _id: ENTRY_ID,
  tenantId: TENANT_A,
  patient: PATIENT_ID,
  doctor: { _id: DOCTOR_ID, firstName: 'Ana', lastName: 'Reyes', specializationId: { _id: 's1', name: 'Pediatrics' } },
  preferredDate: new Date(`${ymd(3)}T00:00:00.000Z`),
  status: 'waiting',
  createdAt: new Date(),
  ...over,
});

const post = (body: unknown) =>
  POST(new NextRequest('http://localhost/api/patients/me/waitlist', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }));

describe('patient waitlist', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient', email: 'p@x.y' } as any);
    vi.mocked(getSignInPatient).mockResolvedValue({ _id: PATIENT_ID, email: 'p@x.y', active: true, accountId: null, tenantIds: [TENANT_A] } as any);
    vi.mocked(activeDoctorById).mockResolvedValue({ _id: DOCTOR_ID, tenantId: TENANT_A, firstName: 'Ana', lastName: 'Reyes' } as any);
    vi.mocked(waitingEntriesOf).mockResolvedValue([]);
    vi.mocked(addToWaitlist).mockResolvedValue({ id: ENTRY_ID } as any);
    vi.mocked(waitlistEntryDoc).mockResolvedValue(entryRow());
    vi.mocked(getSettings).mockResolvedValue({} as any);
  });

  it('GET lists own waiting and recently filled entries, scoped to their clinics, without staff priority', async () => {
    vi.mocked(patientWaitlist).mockResolvedValue([{ ...entryRow(), priority: 5 }]);
    const res = await GET(new NextRequest('http://localhost/api/patients/me/waitlist'));
    expect(res.status).toBe(200);
    const [scope, filledSince] = vi.mocked(patientWaitlist).mock.calls[0];
    expect(scope).toEqual({ patientIds: [PATIENT_ID], tenantIds: [TENANT_A] });
    expect(Date.now() - (filledSince as Date).getTime()).toBeGreaterThanOrEqual(30 * DAY - 1000);
    const body = await res.json();
    expect(body.data.maxActive).toBe(3);
    expect(body.data.entries[0]).toMatchObject({
      _id: ENTRY_ID,
      status: 'waiting',
      lapsed: false,
      preferredDate: ymd(3),
      clinic: { tenantId: TENANT_A, name: 'Sunrise Clinic' },
      doctor: { _id: DOCTOR_ID, firstName: 'Ana', specialization: 'Pediatrics' },
    });
    expect(body.data.entries[0]).not.toHaveProperty('priority');
  });

  it('401 without a token', async () => {
    vi.mocked(verifyPatientAuth).mockResolvedValue(null);
    expect((await post({ doctorId: DOCTOR_ID })).status).toBe(401);
  });

  it('joining needs an active eMCR (booking), leaving does not', async () => {
    const { NextResponse } = await import('next/server');
    vi.mocked(requireActiveEmcr).mockResolvedValueOnce(NextResponse.json({ code: 'ACTIVATION_REQUIRED' }, { status: 402 }));
    expect((await post({ doctorId: DOCTOR_ID })).status).toBe(402);
    expect(addToWaitlist).not.toHaveBeenCalled();

    vi.mocked(removeWaitlistEntry).mockResolvedValue(entryRow({ status: 'removed' }));
    const res = await DELETE(new NextRequest(`http://localhost/api/patients/me/waitlist/${ENTRY_ID}`, { method: 'DELETE' }), {
      params: Promise.resolve({ id: ENTRY_ID }),
    });
    expect(res.status).toBe(200);
    expect(requireActiveEmcr).toHaveBeenCalledTimes(1);
  });

  it("joins at the doctor's clinic on that clinic's record, and audits it", async () => {
    const res = await post({ doctorId: DOCTOR_ID, preferredDate: ymd(3) });
    expect(res.status).toBe(201);
    const [tenantId, patientId, values] = vi.mocked(addToWaitlist).mock.calls[0] as any;
    expect(patientId).toBe(PATIENT_ID);
    expect(tenantId).toBe(TENANT_A);
    expect(values.doctorId).toBe(DOCTOR_ID);
    expect(values.preferredDate.toISOString()).toBe(`${ymd(3)}T00:00:00.000Z`);
    expect(values.priority).toBe(0);
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ userId: PATIENT_ID, userRole: 'patient', action: 'create', dataSubject: PATIENT_ID, resourceId: ENTRY_ID })
    );
    expect((await res.json()).data.entry.status).toBe('waiting');
  });

  it("404 for a doctor at a clinic the patient isn't registered at", async () => {
    vi.mocked(activeDoctorById).mockResolvedValue({ _id: DOCTOR_ID, tenantId: TENANT_B } as any);
    expect((await post({ doctorId: DOCTOR_ID })).status).toBe(404);
    expect(addToWaitlist).not.toHaveBeenCalled();
  });

  it("409 WAITLIST_OFF when the clinic doesn't fill from a waitlist", async () => {
    vi.mocked(getSettings).mockResolvedValue({ automationSettings: { autoWaitlistManagement: false } } as any);
    const res = await post({ doctorId: DOCTOR_ID });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('WAITLIST_OFF');
  });

  it('400 for a day in the past or beyond the booking horizon', async () => {
    expect((await post({ doctorId: DOCTOR_ID, preferredDate: ymd(-2) })).status).toBe(400);
    expect((await post({ doctorId: DOCTOR_ID, preferredDate: ymd(90) })).status).toBe(400);
    expect((await post({ doctorId: DOCTOR_ID, preferredDate: 'tomorrow' })).status).toBe(400);
    expect(addToWaitlist).not.toHaveBeenCalled();
  });

  it('409 ALREADY_WAITING instead of overwriting a live entry at the same clinic', async () => {
    vi.mocked(waitingEntriesOf).mockResolvedValue([entryRow({ doctor: DOCTOR_ID })] as any);
    const res = await post({ doctorId: DOCTOR_ID });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('ALREADY_WAITING');
    expect(addToWaitlist).not.toHaveBeenCalled();
  });

  it('retires a lapsed entry at the same clinic and joins anew', async () => {
    vi.mocked(waitingEntriesOf).mockResolvedValue([entryRow({ doctor: DOCTOR_ID, preferredDate: new Date(Date.now() - 20 * DAY) })] as any);
    expect((await post({ doctorId: DOCTOR_ID })).status).toBe(201);
    expect(removeWaitlistEntry).toHaveBeenCalledWith({ patientIds: [PATIENT_ID], tenantIds: [TENANT_A] }, ENTRY_ID);
    expect(addToWaitlist).toHaveBeenCalled();
  });

  it('409 WAITLIST_LIMIT at the cap across clinics', async () => {
    const elsewhere = (i: number) =>
      entryRow({ _id: `e${i}`, tenantId: `t${i}`, patient: `p${i}`, preferredDate: undefined, doctor: `d${i}` });
    vi.mocked(waitingEntriesOf).mockResolvedValue([elsewhere(1), elsewhere(2), elsewhere(3)] as any);
    const res = await post({ doctorId: DOCTOR_ID });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('WAITLIST_LIMIT');
  });

  it('a family manager joins for the profile and is audited as themselves', async () => {
    const GUARDIAN = '507f1f77bcf86cd799439099';
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, guardianId: GUARDIAN, type: 'patient', email: 'g@x.y' } as any);
    expect((await post({ doctorId: DOCTOR_ID })).status).toBe(201);
    expect(vi.mocked(addToWaitlist).mock.calls[0][1]).toBe(PATIENT_ID);
    expect(vi.mocked(createAuditLog).mock.calls[0][0]).toMatchObject({
      userId: GUARDIAN,
      dataSubject: PATIENT_ID,
      description: expect.stringContaining('family member'),
    });
  });

  it('DELETE only leaves a waiting entry of their own, at their clinics', async () => {
    vi.mocked(removeWaitlistEntry).mockResolvedValue(null);
    const res = await DELETE(new NextRequest(`http://localhost/api/patients/me/waitlist/${ENTRY_ID}`, { method: 'DELETE' }), {
      params: Promise.resolve({ id: ENTRY_ID }),
    });
    expect(res.status).toBe(404);
    expect(removeWaitlistEntry).toHaveBeenCalledWith({ patientIds: [PATIENT_ID], tenantIds: [TENANT_A] }, ENTRY_ID);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('an entry lapses a week after its day', () => {
    expect(isLapsed({ status: 'waiting', preferredDate: new Date(Date.now() - 8 * DAY) })).toBe(true);
    expect(isLapsed({ status: 'waiting', preferredDate: new Date(Date.now() - 6 * DAY) })).toBe(false);
    expect(isLapsed({ status: 'waiting' })).toBe(false);
    expect(isLapsed({ status: 'filled', preferredDate: new Date(0) })).toBe(false);
  });
});
