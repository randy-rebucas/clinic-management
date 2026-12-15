import { describe, it, expect, beforeEach, vi } from 'vitest';
// Route work handed to after() runs inline: there is no request scope in unit tests.
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => fn() }));
import { NextRequest, NextResponse } from 'next/server';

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
vi.mock('@/app/lib/dal', () => ({ deriveKey: (purpose: string) => Buffer.from(`test-key-${purpose}`) }));
vi.mock('@/lib/push-notifications', () => ({ sendPushToTenant: vi.fn(), sendPushToPatientDevices: vi.fn() }));
vi.mock('@/app/lib/auth-helpers', () => ({
  requirePermission: vi.fn(async () => null),
  isAdmin: (s: { role?: string } | null) => s?.role === 'admin' || s?.role === 'owner',
}));
vi.mock('@/lib/api/tenant-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(),
}));
vi.mock('@/lib/data/patient-auth', () => ({ getSignInPatient: vi.fn(), loginGroupRecords: vi.fn(async () => []) }));
vi.mock('@/lib/data/tenants', () => ({ clinicDisplayNames: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, 'Sunrise Clinic']))) }));
vi.mock('@/lib/data/patient-app-schedule', () => {
  class DocumentRequestPendingError extends Error {}
  return {
    DocumentRequestPendingError,
    patientDocumentRequests: vi.fn(),
    ownedDocumentRequestDoc: vi.fn(),
    cancelDocumentRequest: vi.fn(),
    certifiableVisit: vi.fn(),
    pendingDocumentRequestExists: vi.fn(async () => false),
    createPatientDocumentRequest: vi.fn(),
  };
});
vi.mock('@/lib/data/lab-results', () => ({ patientLabs: vi.fn(async () => []), labFields: (d: any) => d }));
vi.mock('@/lib/data/prescriptions', () => ({ patientPrescriptions: vi.fn(async () => []) }));
vi.mock('@/lib/data/visits', () => ({ visitExists: vi.fn(), patientVisits: vi.fn(async () => []) }));
vi.mock('@/lib/data/document-seals', () => ({ revokeSealsSince: vi.fn() }));
vi.mock('@/lib/data/document-requests', () => ({
  getDocumentRequest: vi.fn(),
  decideDocumentRequest: vi.fn(),
  clinicPatientActive: vi.fn(),
  saveClinicalAbstract: vi.fn(),
}));
vi.mock('@/lib/clinic-timezone', () => ({ getTenantTimezone: vi.fn(async () => 'Asia/Manila') }));

import { verifyPatientAuth } from '@/app/lib/patient-auth';
import { createAuditLog } from '@/lib/audit';
import { requireActiveEmcr } from '@/lib/emcr/activation';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { sendPushToPatientDevices } from '@/lib/push-notifications';
import { getSignInPatient } from '@/lib/data/patient-auth';
import {
  DocumentRequestPendingError,
  cancelDocumentRequest,
  certifiableVisit,
  createPatientDocumentRequest,
  ownedDocumentRequestDoc,
  patientDocumentRequests,
  pendingDocumentRequestExists,
} from '@/lib/data/patient-app-schedule';
import { revokeSealsSince } from '@/lib/data/document-seals';
import { visitExists, patientVisits } from '@/lib/data/visits';
import { clinicPatientActive, decideDocumentRequest, getDocumentRequest, saveClinicalAbstract } from '@/lib/data/document-requests';
import { GET, POST } from '@/app/api/patients/me/document-requests/route';
import { DELETE } from '@/app/api/patients/me/document-requests/[id]/route';
import { POST as pdfLink } from '@/app/api/patients/me/document-requests/[id]/pdf-link/route';
import { PATCH } from '@/app/api/document-requests/[id]/route';
import { GET as getAbstract, PUT as putAbstract } from '@/app/api/document-requests/[id]/abstract/route';
import { patientLabs } from '@/lib/data/lab-results';
import { readDocumentRequestLinkToken } from '@/lib/document-request-link';

const PATIENT_ID = '507f1f77bcf86cd799439033';
const TENANT_A = '507f1f77bcf86cd799439011';
const TENANT_B = '507f1f77bcf86cd799439022';
const REQUEST_ID = '507f1f77bcf86cd799439088';
const STAFF_ID = '507f1f77bcf86cd799439099';
const VISIT_ID = '507f1f77bcf86cd7994390aa';
const DAY = 24 * 60 * 60 * 1000;

const requestRow = (over: Record<string, unknown> = {}): any => ({
  _id: REQUEST_ID,
  tenantId: TENANT_A,
  patient: PATIENT_ID,
  kind: 'medical_records',
  requestCode: 'MRR-000007',
  purpose: 'insurance',
  status: 'pending',
  decisionNote: 'internal note',
  createdAt: new Date('2026-10-01T02:00:00Z'),
  ...over,
});

const json = (url: string, method: string, body?: unknown) =>
  new NextRequest(url, { method, ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}) });
const idParams = (id = REQUEST_ID) => ({ params: Promise.resolve({ id }) });
const create = (body: unknown) => POST(json('http://localhost/api/patients/me/document-requests', 'POST', body));

function signIn(tenantIds: string[]) {
  vi.mocked(getSignInPatient).mockResolvedValue({ _id: PATIENT_ID, active: true, accountId: null, tenantIds } as any);
}

/** As the data module stores it: the code from the kind's prefix and the clinic's counter (7). */
function acceptCreate() {
  vi.mocked(pendingDocumentRequestExists).mockResolvedValue(false);
  vi.mocked(createPatientDocumentRequest).mockImplementation(async (tenantId, patient, { prefix, visitId, ...values }) => ({
    _id: REQUEST_ID,
    tenantId,
    patient,
    ...values,
    ...(visitId ? { visit: visitId } : {}),
    requestCode: `${prefix}-000007`,
    status: 'pending',
    createdAt: new Date(),
  }) as any);
}
const createdWith = () => vi.mocked(createPatientDocumentRequest).mock.calls[0];

describe('patient document requests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient' } as any);
    signIn([TENANT_A]);
  });

  it('lists requests gated by eMCR records, hiding staff-only fields, with the purposes per kind', async () => {
    vi.mocked(patientDocumentRequests).mockResolvedValue([requestRow({ status: 'released', availableUntil: new Date(Date.now() + DAY), decidedBy: STAFF_ID })]);
    const res = await GET(new NextRequest('http://localhost/api/patients/me/document-requests'));
    expect(res.status).toBe(200);
    expect(requireActiveEmcr).toHaveBeenCalledWith(expect.anything(), 'records');
    expect(patientDocumentRequests).toHaveBeenCalledWith({ patientIds: [PATIENT_ID], tenantIds: [TENANT_A] }, undefined);
    const body = await res.json();
    expect(body.data.requests[0]).toMatchObject({
      kind: 'medical_records',
      kindLabel: 'Medical records',
      requestCode: 'MRR-000007',
      clinic: { tenantId: TENANT_A, name: 'Sunrise Clinic' },
      purposeLabel: 'Insurance or HMO claim',
      status: 'released',
      downloadable: true,
      // A note on a release is for staff; only declines and withdrawals show one.
      decisionNote: null,
    });
    expect(body.data.purposes.medical_certificate.map((p: any) => p.value)).toContain('sick_leave');
  });

  describe('medical records', () => {
    it('creates a request at the only clinic with a clinic-numbered code', async () => {
      acceptCreate();
      const res = await create({ kind: 'medical_records', purpose: 'second_opinion', periodFrom: '2026-01-01' });
      expect(res.status).toBe(201);
      const [tenantId, patient, values] = createdWith();
      expect([tenantId, patient]).toEqual([TENANT_A, PATIENT_ID]);
      expect(values).toMatchObject({ kind: 'medical_records', prefix: 'MRR', purpose: 'second_opinion', periodFrom: '2026-01-01' });
      expect((await res.json()).data.request).toMatchObject({ requestCode: 'MRR-000007', status: 'pending', periodFrom: '2026-01-01', periodTo: null, visit: null });
      expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_A, action: 'create', dataSubject: PATIENT_ID }));
    });

    it('asks which clinic when the person has several, and refuses clinics that are not theirs', async () => {
      signIn([TENANT_A, TENANT_B]);
      const ambiguous = await create({ kind: 'medical_records', purpose: 'personal' });
      expect(ambiguous.status).toBe(400);
      expect((await ambiguous.json()).code).toBe('CHOOSE_CLINIC');

      const foreign = await create({ kind: 'medical_records', purpose: 'personal', tenantId: '507f1f77bcf86cd7994390ff' });
      expect(foreign.status).toBe(404);
      expect(createPatientDocumentRequest).not.toHaveBeenCalled();
    });

    it('validates purposes, notes and the period', async () => {
      for (const body of [
        { kind: 'medical_records', purpose: 'other' },
        { kind: 'medical_records', purpose: 'sick_leave' },
        { kind: 'medical_records', purpose: 'personal', periodFrom: '2026-05-01', periodTo: '2026-01-01' },
        { kind: 'medical_records', purpose: 'personal', visitId: VISIT_ID },
      ]) {
        expect((await create(body)).status).toBe(400);
      }
      expect(createPatientDocumentRequest).not.toHaveBeenCalled();
    });

    it('allows one pending request of a kind per clinic, including when two arrive at once', async () => {
      vi.mocked(pendingDocumentRequestExists).mockResolvedValue(true);
      const res = await create({ kind: 'medical_records', purpose: 'personal' });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('ALREADY_PENDING');
      expect(pendingDocumentRequestExists).toHaveBeenCalledWith(TENANT_A, PATIENT_ID, 'medical_records');

      vi.mocked(pendingDocumentRequestExists).mockResolvedValue(false);
      vi.mocked(createPatientDocumentRequest).mockRejectedValue(new DocumentRequestPendingError());
      expect((await create({ kind: 'medical_records', purpose: 'personal' })).status).toBe(409);
    });
  });

  describe('medical certificates', () => {
    const visitRow = { _id: VISIT_ID, tenantId: TENANT_B, patient: PATIENT_ID, visitCode: 'V-000201', date: new Date('2026-10-28T02:00:00Z') };

    it('certifies one of the person’s own written-up visits, at that visit’s clinic', async () => {
      signIn([TENANT_A, TENANT_B]);
      acceptCreate();
      vi.mocked(certifiableVisit).mockResolvedValue(visitRow);

      const res = await create({ kind: 'medical_certificate', purpose: 'sick_leave', visitId: VISIT_ID });
      expect(res.status).toBe(201);
      expect(certifiableVisit).toHaveBeenCalledWith(VISIT_ID, [PATIENT_ID], [TENANT_A, TENANT_B]);

      const [tenantId, , values] = createdWith();
      expect(tenantId).toBe(TENANT_B);
      expect(values).toMatchObject({ visitId: VISIT_ID, prefix: 'MCR' });
      expect(values).not.toHaveProperty('periodFrom');
      expect((await res.json()).data.request).toMatchObject({ kind: 'medical_certificate', visit: { _id: VISIT_ID, visitCode: 'V-000201' } });
    });

    it('needs a visit, only certificate purposes, and no clinic or period', async () => {
      for (const body of [
        { kind: 'medical_certificate', purpose: 'sick_leave' },
        { kind: 'medical_certificate', purpose: 'second_opinion', visitId: VISIT_ID },
        { kind: 'medical_certificate', purpose: 'sick_leave', visitId: VISIT_ID, periodFrom: '2026-01-01' },
        { kind: 'medical_certificate', purpose: 'sick_leave', visitId: VISIT_ID, tenantId: TENANT_A },
      ]) {
        expect((await create(body)).status).toBe(400);
      }
    });

    it('404s for a visit that isn’t theirs, or is a draft or cancelled', async () => {
      vi.mocked(certifiableVisit).mockResolvedValue(null);
      expect((await create({ kind: 'medical_certificate', purpose: 'school', visitId: VISIT_ID })).status).toBe(404);
      expect(createPatientDocumentRequest).not.toHaveBeenCalled();
    });
  });

  describe('clinical abstracts', () => {
    it('asks a clinic like a records request, without a period or a visit', async () => {
      acceptCreate();
      const res = await create({ kind: 'clinical_abstract', purpose: 'employment' });
      expect(res.status).toBe(201);
      const [tenantId, , values] = createdWith();
      expect(values.prefix).toBe('CAR');
      expect(tenantId).toBe(TENANT_A);
      expect(values).not.toHaveProperty('periodFrom');

      for (const body of [
        { kind: 'clinical_abstract', purpose: 'employment', periodFrom: '2026-01-01' },
        { kind: 'clinical_abstract', purpose: 'employment', visitId: VISIT_ID },
        { kind: 'clinical_abstract', purpose: 'sick_leave' },
      ]) {
        expect((await create(body)).status).toBe(400);
      }
    });
  });

  it('cancels only a pending request', async () => {
    vi.mocked(ownedDocumentRequestDoc).mockResolvedValue(requestRow({ status: 'released' }));
    vi.mocked(cancelDocumentRequest).mockResolvedValue(null);
    const res = await DELETE(json(`http://localhost/api/patients/me/document-requests/${REQUEST_ID}`, 'DELETE'), idParams());
    expect(res.status).toBe(409);
    expect(cancelDocumentRequest).toHaveBeenCalledWith(REQUEST_ID);

    vi.mocked(cancelDocumentRequest).mockResolvedValue(requestRow({ status: 'cancelled' }));
    const ok = await DELETE(json(`http://localhost/api/patients/me/document-requests/${REQUEST_ID}`, 'DELETE'), idParams());
    expect(ok.status).toBe(200);
    expect((await ok.json()).data.request.status).toBe('cancelled');
  });

  it('never finds another person’s request', async () => {
    vi.mocked(ownedDocumentRequestDoc).mockResolvedValue(null);
    const res = await pdfLink(json('http://localhost/x', 'POST'), idParams());
    expect(res.status).toBe(404);
    expect(ownedDocumentRequestDoc).toHaveBeenCalledWith({ patientIds: [PATIENT_ID], tenantIds: [TENANT_A] }, REQUEST_ID);
  });

  it('links to a released document only while it is downloadable', async () => {
    vi.mocked(ownedDocumentRequestDoc).mockResolvedValue(requestRow());
    const pending = await pdfLink(json('http://localhost/x', 'POST'), idParams());
    expect(pending.status).toBe(409);
    expect((await pending.json()).code).toBe('NOT_RELEASED');

    vi.mocked(ownedDocumentRequestDoc).mockResolvedValue(requestRow({ status: 'released', availableUntil: new Date(Date.now() - 1000) }));
    expect((await pdfLink(json('http://localhost/x', 'POST'), idParams())).status).toBe(410);

    vi.mocked(ownedDocumentRequestDoc).mockResolvedValue(requestRow({ status: 'released', availableUntil: new Date(Date.now() + DAY) }));
    const ok = await pdfLink(json('http://localhost/x', 'POST'), idParams());
    expect(ok.status).toBe(200);
    const { url } = (await ok.json()).data;
    expect(readDocumentRequestLinkToken(url.split('/api/requested-documents/')[1])).toBe(REQUEST_ID);
  });
});

/** A request as lib/data/document-requests returns it (string ids). */
const staffRow = (over: Record<string, unknown> = {}) => ({ ...requestRow(), _id: REQUEST_ID, tenantId: TENANT_A, patient: PATIENT_ID, ...over }) as any;

describe('staff decisions on document requests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireTenantSession).mockResolvedValue({
      session: { userId: STAFF_ID, email: 'doc@clinic.ph', role: 'doctor', tenantId: TENANT_A },
      tenantId: TENANT_A,
    } as any);
    vi.mocked(getDocumentRequest).mockResolvedValue(staffRow());
    vi.mocked(clinicPatientActive).mockResolvedValue(true);
    vi.mocked(visitExists).mockResolvedValue(true);
  });

  const patch = (body: unknown) => PATCH(json(`http://localhost/api/document-requests/${REQUEST_ID}`, 'PATCH', body), idParams());
  const certificate = (over: Record<string, unknown> = {}) => staffRow({ kind: 'medical_certificate', requestCode: 'MCR-000001', visit: VISIT_ID, ...over });

  it('needs visits write', async () => {
    vi.mocked(requirePermission).mockResolvedValueOnce(NextResponse.json({ success: false }, { status: 403 }) as any);
    expect((await patch({ action: 'release' })).status).toBe(403);
    expect(requirePermission).toHaveBeenCalledWith(expect.anything(), 'visits', 'write');
  });

  it('releasing records sets the cutoff and a 30-day window, from pending only, and tells the patient', async () => {
    vi.mocked(decideDocumentRequest).mockResolvedValue(staffRow({ status: 'released' }));
    const before = Date.now();
    expect((await patch({ action: 'release' })).status).toBe(200);
    const [tenant, id, from, set] = vi.mocked(decideDocumentRequest).mock.calls[0] as any;
    expect([tenant, id, from]).toEqual([TENANT_A, REQUEST_ID, 'pending']);
    expect(set.status).toBe('released');
    expect(set.decidedById).toBe(STAFF_ID);
    expect(set.cutoff.getTime()).toBeGreaterThanOrEqual(before);
    expect(set.availableUntil.getTime() - set.cutoff.getTime()).toBe(30 * DAY);
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'data_export', dataSubject: PATIENT_ID }));
    // Sent from after(), behind the audit write.
    await vi.waitFor(() =>
      expect(sendPushToPatientDevices).toHaveBeenCalledWith(PATIENT_ID, expect.objectContaining({ tag: `document-request-${REQUEST_ID}` }), expect.anything())
    );
  });

  it('releasing a certificate needs its visit still written up, and sets no cutoff', async () => {
    vi.mocked(getDocumentRequest).mockResolvedValue(certificate());
    vi.mocked(visitExists).mockResolvedValueOnce(false);
    expect((await patch({ action: 'release' })).status).toBe(409);
    expect(decideDocumentRequest).not.toHaveBeenCalled();

    vi.mocked(decideDocumentRequest).mockResolvedValue(certificate({ status: 'released' }));
    expect((await patch({ action: 'release' })).status).toBe(200);
    expect(vi.mocked(visitExists).mock.calls[1]).toEqual([TENANT_A, VISIT_ID, { patientId: PATIENT_ID, statuses: ['open', 'closed'] }]);
    const set = (vi.mocked(decideDocumentRequest).mock.calls as any)[0][3];
    expect(set).not.toHaveProperty('cutoff');
    expect(set.availableUntil).toBeInstanceOf(Date);
  });

  it('only doctors and admins release a certificate', async () => {
    vi.mocked(requireTenantSession).mockResolvedValue({
      session: { userId: STAFF_ID, email: 'nurse@clinic.ph', role: 'nurse' },
      tenantId: TENANT_A,
    } as any);
    vi.mocked(getDocumentRequest).mockResolvedValue(certificate());
    const res = await patch({ action: 'release' });
    expect(res.status).toBe(403);
    expect(decideDocumentRequest).not.toHaveBeenCalled();
  });

  it('refuses to release for a record that is no longer active', async () => {
    vi.mocked(clinicPatientActive).mockResolvedValue(false);
    expect((await patch({ action: 'release' })).status).toBe(409);
    expect(decideDocumentRequest).not.toHaveBeenCalled();
  });

  it('decline needs a reason; revoke works on released documents only', async () => {
    expect((await patch({ action: 'decline' })).status).toBe(400);

    vi.mocked(decideDocumentRequest).mockResolvedValue(null);
    expect((await patch({ action: 'revoke' })).status).toBe(409);
    expect((vi.mocked(decideDocumentRequest).mock.calls as any)[0][2]).toBe('released');
    expect(sendPushToPatientDevices).not.toHaveBeenCalled();
  });

  it('withdrawing a certificate voids the patient copies issued since its release', async () => {
    const releasedAt = new Date('2026-10-29T02:00:00Z');
    vi.mocked(getDocumentRequest).mockResolvedValue(certificate({ status: 'released', decidedAt: releasedAt }));
    vi.mocked(decideDocumentRequest).mockResolvedValue(certificate({ status: 'revoked' }));
    expect((await patch({ action: 'revoke', note: 'Issued in error' })).status).toBe(200);
    const [filter, by] = vi.mocked(revokeSealsSince).mock.calls[0];
    expect(filter).toEqual({
      tenantId: TENANT_A,
      documentType: 'medical_certificate',
      documentId: VISIT_ID,
      copyType: 'patient',
      since: releasedAt,
    });
    expect(by.reason).toBe('Issued in error');
  });

  it('withdrawing a records copy leaves seals alone (its seal reads the request’s status)', async () => {
    vi.mocked(getDocumentRequest).mockResolvedValue(staffRow({ status: 'released' }));
    vi.mocked(decideDocumentRequest).mockResolvedValue(staffRow({ status: 'revoked' }));
    expect((await patch({ action: 'revoke' })).status).toBe(200);
    expect(revokeSealsSince).not.toHaveBeenCalled();
  });
});

describe('clinical abstract writing and release', () => {
  const abstractRow = (over: Record<string, unknown> = {}) => staffRow({ kind: 'clinical_abstract', requestCode: 'CAR-000001', ...over });
  const url = `http://localhost/api/document-requests/${REQUEST_ID}`;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireTenantSession).mockResolvedValue({
      session: { userId: STAFF_ID, email: 'doc@clinic.ph', role: 'doctor', tenantId: TENANT_A },
      tenantId: TENANT_A,
    } as any);
    vi.mocked(clinicPatientActive).mockResolvedValue(true);
  });

  it('starts from a draft built from the chart, merging diagnoses across visits', async () => {
    vi.mocked(getDocumentRequest).mockResolvedValue(abstractRow());
    vi.mocked(patientVisits).mockResolvedValue(
      [
        { date: new Date('2026-05-08T02:00:00Z'), visitType: 'follow-up', chiefComplaint: 'Follow-up', diagnoses: [{ code: 'J18.9', description: 'Pneumonia' }], treatmentPlan: { followUp: { instructions: 'Return if fever recurs' } } },
        { date: new Date('2026-05-01T02:00:00Z'), visitType: 'consultation', chiefComplaint: 'Cough', diagnoses: [{ code: 'J18.9', description: 'Pneumonia' }, { code: 'I10', description: 'Hypertension' }] },
      ] as any
    );
    vi.mocked(patientLabs).mockResolvedValue([{ orderDate: new Date('2026-05-01T02:00:00Z'), request: { testType: 'CBC' }, results: { wbc: 14.2 }, abnormalFlags: { wbc: 'high' } }] as any);

    const res = await getAbstract(json(`${url}/abstract`, 'GET'), idParams());
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.fromChart).toBe(true);
    expect(data.abstract.diagnosis).toBe('J18.9 Pneumonia\nI10 Hypertension');
    expect(data.abstract.chiefComplaint).toBe('Follow-up');
    expect(data.abstract.consultations).toBe('May 1, 2026 (consultation); May 8, 2026 (follow-up)');
    expect(data.abstract.diagnostics).toContain('wbc 14.2 (high)');
    expect(data.abstract.recommendations).toBe('Return if fever recurs');
    // The doctor writes the present condition; nothing in the chart says it.
    expect(data.missing).toEqual(['condition']);
    expect(vi.mocked(getDocumentRequest).mock.calls[0]).toEqual([TENANT_A, REQUEST_ID, { kind: 'clinical_abstract' }]);
  });

  it('saving needs visits write, works only while pending, and makes the saver the author', async () => {
    vi.mocked(getDocumentRequest).mockResolvedValue(abstractRow());
    vi.mocked(saveClinicalAbstract).mockResolvedValue(true);
    const res = await putAbstract(json(`${url}/abstract`, 'PUT', { diagnosis: 'J18.9 Pneumonia', condition: 'Recovered', history: '' }), idParams());
    expect(res.status).toBe(200);
    expect(requirePermission).toHaveBeenCalledWith(expect.anything(), 'visits', 'write');
    const [tenant, id, abstract, author] = vi.mocked(saveClinicalAbstract).mock.calls[0] as any;
    expect([tenant, id]).toEqual([TENANT_A, REQUEST_ID]);
    expect(abstract).toEqual({ diagnosis: 'J18.9 Pneumonia', condition: 'Recovered' });
    expect(author).toBe(STAFF_ID);
    expect((await res.json()).data.missing).toEqual([]);

    vi.mocked(saveClinicalAbstract).mockResolvedValue(false);
    expect((await putAbstract(json(`${url}/abstract`, 'PUT', { diagnosis: 'x' }), idParams())).status).toBe(409);
    expect((await putAbstract(json(`${url}/abstract`, 'PUT', { signature: 'x' }), idParams())).status).toBe(400);
  });

  it('can’t be released until the required sections are saved', async () => {
    // Text that was never saved doesn't count: only what a doctor saved and signs.
    vi.mocked(getDocumentRequest).mockResolvedValue(abstractRow({ abstract: { diagnosis: 'x', condition: 'y' } }));
    const unsaved = await PATCH(json(url, 'PATCH', { action: 'release' }), idParams());
    expect(unsaved.status).toBe(409);
    expect((await unsaved.json()).code).toBe('ABSTRACT_INCOMPLETE');

    vi.mocked(getDocumentRequest).mockResolvedValue(abstractRow({ abstract: { diagnosis: 'x' }, abstractSavedAt: new Date() }));
    const partial = await PATCH(json(url, 'PATCH', { action: 'release' }), idParams());
    expect((await partial.json()).error).toContain('present condition');
    expect(decideDocumentRequest).not.toHaveBeenCalled();

    vi.mocked(getDocumentRequest).mockResolvedValue(abstractRow({ abstract: { diagnosis: 'x', condition: 'y' }, abstractSavedAt: new Date() }));
    vi.mocked(decideDocumentRequest).mockResolvedValue(abstractRow({ status: 'released' }));
    expect((await PATCH(json(url, 'PATCH', { action: 'release' }), idParams())).status).toBe(200);
    expect((vi.mocked(decideDocumentRequest).mock.calls as any)[0][3]).not.toHaveProperty('cutoff');
  });
});
