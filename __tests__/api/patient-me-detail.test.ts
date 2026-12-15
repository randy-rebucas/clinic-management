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
vi.mock('@/lib/data/patient-auth', () => ({ getSignInPatient: vi.fn(), loginGroupRecords: vi.fn().mockResolvedValue([]) }));
vi.mock('@/lib/data/patient-app-records', () => ({ patientLab: vi.fn(), patientDocument: vi.fn() }));
vi.mock('@/lib/document-file', () => ({ loadDocumentFile: vi.fn() }));

import { verifyPatientAuth } from '@/app/lib/patient-auth';
import { recordPatientRefused, createAuditLog } from '@/lib/audit';
import { getSignInPatient, loginGroupRecords } from '@/lib/data/patient-auth';
import { patientDocument, patientLab } from '@/lib/data/patient-app-records';
import { loadDocumentFile } from '@/lib/document-file';
import { GET as getLabResult } from '@/app/api/patients/me/lab-results/[id]/route';
import { GET as getDocument } from '@/app/api/patients/me/documents/[id]/route';

const PATIENT_ID = '507f1f77bcf86cd799439033';
const TENANT_A = '507f1f77bcf86cd799439011';
const RECORD_ID = '507f1f77bcf86cd799439044';

const signedIn = (extra: Record<string, unknown> = {}) =>
  vi.mocked(getSignInPatient).mockResolvedValue({ _id: PATIENT_ID, email: 'p@x.y', active: true, accountId: null, tenantIds: [TENANT_A], ...extra } as any);
const call = (handler: typeof getLabResult, id: string, url = `http://localhost/api/x/${id}`) =>
  handler(new NextRequest(url), { params: Promise.resolve({ id }) });

describe('patient /me detail routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient' } as any);
    signedIn();
  });

  it('401 without a token', async () => {
    vi.mocked(verifyPatientAuth).mockResolvedValue(null);
    expect((await call(getLabResult, RECORD_ID)).status).toBe(401);
  });

  it('403 for an inactive patient, and the refusal is audited', async () => {
    signedIn({ active: false });
    expect((await call(getLabResult, RECORD_ID)).status).toBe(403);
    expect(recordPatientRefused).toHaveBeenCalled();
    expect(patientLab).not.toHaveBeenCalled();
  });

  it('404 for a malformed id without querying', async () => {
    expect((await call(getLabResult, 'nope')).status).toBe(404);
    expect(patientLab).not.toHaveBeenCalled();
  });

  it("scopes the lookup to the patient's own record at their clinics, without staff-only fields", async () => {
    vi.mocked(patientLab).mockResolvedValue({
      _id: RECORD_ID,
      status: 'completed',
      results: { hb: 13 },
      thirdPartyLab: { labName: 'X', apiEndpoint: 'https://x' },
      reviewedBy: 'u1',
      notificationSent: true,
      attachments: [{ _id: 'f1', filename: 'a.pdf', url: 'data:...', gridFsId: 'g', notes: 'n', uploadedBy: 'u' }],
    } as any);
    const res = await call(getLabResult, RECORD_ID);
    expect(res.status).toBe(200);
    expect(patientLab).toHaveBeenCalledWith({ patientIds: [PATIENT_ID], tenantIds: [TENANT_A] }, RECORD_ID);
    // Integration internals, file contents/locations and staff bookkeeping are never sent to the patient.
    const { data } = await res.json();
    expect(data).toEqual({ _id: RECORD_ID, status: 'completed', results: { hb: 13 }, attachments: [{ _id: 'f1', filename: 'a.pdf' }] });
  });

  it("narrows to the session's clinic when the token carries one", async () => {
    const TENANT_B = '507f1f77bcf86cd799439022';
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient', tid: TENANT_B } as any);
    signedIn({ tenantIds: [TENANT_A, TENANT_B] });
    vi.mocked(patientLab).mockResolvedValue({ _id: RECORD_ID } as any);
    expect((await call(getLabResult, RECORD_ID)).status).toBe(200);
    expect(patientLab).toHaveBeenCalledWith({ patientIds: [PATIENT_ID], tenantIds: [TENANT_B] }, RECORD_ID);
  });

  it("reads across the person's linked records at their other clinics", async () => {
    const TENANT_B = '507f1f77bcf86cd799439022';
    const LINKED_ID = '507f1f77bcf86cd799439055';
    signedIn({ accountId: PATIENT_ID });
    vi.mocked(loginGroupRecords).mockResolvedValueOnce([{ _id: LINKED_ID, tenantIds: [TENANT_B] }] as any);
    vi.mocked(patientLab).mockResolvedValue({ _id: RECORD_ID } as any);

    expect((await call(getLabResult, RECORD_ID)).status).toBe(200);
    // The other active records of the same login group.
    expect(loginGroupRecords).toHaveBeenCalledWith(PATIENT_ID, PATIENT_ID, 20);
    expect(patientLab).toHaveBeenCalledWith({ patientIds: [PATIENT_ID, LINKED_ID], tenantIds: [TENANT_A, TENANT_B] }, RECORD_ID);
  });

  it("404 when the record isn't the patient's", async () => {
    vi.mocked(patientLab).mockResolvedValue(null);
    expect((await call(getLabResult, RECORD_ID)).status).toBe(404);
  });

  it('serves the patient\'s document file, and audits the download', async () => {
    vi.mocked(patientDocument).mockResolvedValue({ _id: RECORD_ID, patient: PATIENT_ID, filename: 'cbc.pdf', tenantId: TENANT_A } as any);
    vi.mocked(loadDocumentFile).mockResolvedValue({ body: new Uint8Array(Buffer.from('%PDF')), contentType: 'application/pdf', size: 4 });

    const res = await call(getDocument, RECORD_ID, `http://localhost/api/patients/me/documents/${RECORD_ID}?download=true`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/pdf');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    expect(patientDocument).toHaveBeenCalledWith({ patientIds: [PATIENT_ID], tenantIds: [TENANT_A] }, RECORD_ID);
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'download', userRole: 'patient' }));
  });
});
