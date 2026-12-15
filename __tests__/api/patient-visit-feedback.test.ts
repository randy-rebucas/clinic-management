import { describe, it, expect, beforeEach, vi } from 'vitest';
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
vi.mock('@/lib/middleware/rate-limit', () => ({
  applyRateLimit: vi.fn(async () => null),
  getClientIp: vi.fn(() => '9.9.9.9'),
  rateLimiters: { api: vi.fn() },
}));
vi.mock('@/lib/data/patient-auth', () => ({ getSignInPatient: vi.fn(), loginGroupRecords: vi.fn().mockResolvedValue([]) }));
vi.mock('@/lib/data/tenants', () => ({ clinicDisplayNames: vi.fn() }));
vi.mock('@/lib/data/patient-app-records', () => ({ feedbackRequestedVisit: vi.fn(), pendingFeedbackVisits: vi.fn() }));
vi.mock('@/lib/data/surveys', () => ({ surveyExists: vi.fn(), insertSurvey: vi.fn() }));

import { verifyPatientAuth } from '@/app/lib/patient-auth';
import { createAuditLog } from '@/lib/audit';
import { getSignInPatient } from '@/lib/data/patient-auth';
import { clinicDisplayNames } from '@/lib/data/tenants';
import { feedbackRequestedVisit, pendingFeedbackVisits } from '@/lib/data/patient-app-records';
import { insertSurvey, surveyExists } from '@/lib/data/surveys';
import { POST } from '@/app/api/patients/me/visits/[id]/feedback/route';
import { GET as pending } from '@/app/api/patients/me/feedback/pending/route';

const PATIENT_ID = '507f1f77bcf86cd799439033';
const TENANT_A = '507f1f77bcf86cd799439011';
const VISIT_ID = '507f1f77bcf86cd799439055';
const VISIT_2 = '507f1f77bcf86cd799439056';

const SCOPE = { patientIds: [PATIENT_ID], tenantIds: [TENANT_A] };
const signedIn = () =>
  vi.mocked(getSignInPatient).mockResolvedValue({ _id: PATIENT_ID, email: 'p@x.y', active: true, accountId: null, tenantIds: [TENANT_A] } as any);
const recentVisit = {
  _id: VISIT_ID,
  tenantId: TENANT_A,
  patient: PATIENT_ID,
  date: new Date(Date.now() - 2 * 86_400_000),
};
const submit = (body: unknown, id = VISIT_ID) =>
  POST(
    new NextRequest(`http://localhost/api/patients/me/visits/${id}/feedback`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
    { params: Promise.resolve({ id }) }
  );

describe('patient visit feedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient', email: 'p@x.y' } as any);
    signedIn();
    vi.mocked(feedbackRequestedVisit).mockResolvedValue(recentVisit);
    vi.mocked(surveyExists).mockResolvedValue(false);
    vi.mocked(insertSurvey).mockResolvedValue(true);
  });

  it('401 without a token', async () => {
    vi.mocked(verifyPatientAuth).mockResolvedValue(null);
    expect((await submit({ overallRating: 5 })).status).toBe(401);
    expect(insertSurvey).not.toHaveBeenCalled();
  });

  it('only for their own visit, at their clinics, that the clinic asked about', async () => {
    vi.mocked(feedbackRequestedVisit).mockResolvedValue(null);
    expect((await submit({ overallRating: 5 })).status).toBe(404);
    // Not drafts, and only one the clinic asked about (lib/data/patient-app-records.ts).
    expect(feedbackRequestedVisit).toHaveBeenCalledWith(SCOPE, VISIT_ID);
    expect(insertSurvey).not.toHaveBeenCalled();
  });

  it('404 once the 30-day window has passed', async () => {
    vi.mocked(feedbackRequestedVisit).mockResolvedValue({ ...recentVisit, date: new Date(Date.now() - 31 * 86_400_000) });
    expect((await submit({ overallRating: 5 })).status).toBe(404);
  });

  it('400 without an overall rating', async () => {
    const res = await submit({ comments: 'hi' });
    expect(res.status).toBe(400);
    expect(insertSurvey).not.toHaveBeenCalled();
  });

  it('saves the response for the visit and audits it', async () => {
    const res = await submit({ overallRating: 4, doctorRating: 5, comments: 'Kind doctor' });
    expect(res.status).toBe(201);
    expect((await res.json()).data).toEqual({ alreadySubmitted: false });
    expect(insertSurvey).toHaveBeenCalledWith(
      expect.objectContaining({
        visitId: String(recentVisit._id).toLowerCase(),
        tenantId: String(recentVisit.tenantId).toLowerCase(),
        patientId: String(recentVisit.patient).toLowerCase(),
        overallRating: 4,
        doctorRating: 5,
        comments: 'Kind doctor',
        ipAddress: '9.9.9.9',
      })
    );
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: PATIENT_ID,
        userRole: 'patient',
        tenantId: TENANT_A,
        action: 'create',
        resource: 'visit',
        resourceId: VISIT_ID,
        dataSubject: recentVisit.patient,
      })
    );
  });

  it('a second submission is a harmless no-op', async () => {
    vi.mocked(surveyExists).mockResolvedValue(true);
    const res = await submit({ overallRating: 1 });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ alreadySubmitted: true });
    expect(insertSurvey).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('a guardian answering for a family member is audited as themselves', async () => {
    const GUARDIAN = '507f1f77bcf86cd799439099';
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, guardianId: GUARDIAN, type: 'patient' } as any);
    expect((await submit({ overallRating: 5 })).status).toBe(201);
    expect(vi.mocked(createAuditLog).mock.calls[0][0]).toMatchObject({ userId: GUARDIAN, description: expect.stringContaining('family member') });
  });
});

describe('pending visit feedback', () => {
  const get = () => pending(new NextRequest('http://localhost/api/patients/me/feedback/pending'));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient' } as any);
    signedIn();
    vi.mocked(clinicDisplayNames).mockResolvedValue(new Map([[TENANT_A, 'Sunrise Clinic']]));
  });

  it('401 without a token', async () => {
    vi.mocked(verifyPatientAuth).mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });

  it('lists recent asked-about visits with no response yet, with only what the prompt needs', async () => {
    vi.mocked(pendingFeedbackVisits).mockResolvedValue([
      { _id: VISIT_ID, date: recentVisit.date, tenantId: TENANT_A, visitType: 'consultation', provider: { _id: 'u1', name: 'Maria Santos' } },
    ]);

    const res = await get();
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toEqual([
      {
        visitId: VISIT_ID,
        visitDate: recentVisit.date.toISOString(),
        visitType: 'consultation',
        providerName: 'Dr. Maria Santos',
        clinicName: 'Sunrise Clinic',
        tenantId: TENANT_A,
      },
    ]);
    const [scope, since, limit] = vi.mocked(pendingFeedbackVisits).mock.calls[0];
    expect(scope).toEqual(SCOPE);
    expect(Date.now() - since.getTime()).toBeGreaterThan(29 * 86_400_000);
    expect(limit).toBe(5);
  });

  it('empty when nothing is pending', async () => {
    vi.mocked(pendingFeedbackVisits).mockResolvedValue([]);
    expect((await (await get()).json()).data).toEqual([]);
    expect(clinicDisplayNames).not.toHaveBeenCalled();
  });
});
