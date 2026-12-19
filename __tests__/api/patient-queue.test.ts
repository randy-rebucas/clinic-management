import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/logger', () => ({ default: { error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/audit', () => ({ recordPatientRefused: vi.fn(), createAuditLog: vi.fn() }));
vi.mock('@/lib/emcr/activation', () => ({ requireActiveEmcr: vi.fn(async () => null) }));
vi.mock('@/lib/data/patient-auth', () => ({ getSignInPatient: vi.fn(), loginGroupRecords: vi.fn(async () => []) }));
vi.mock('@/lib/data/queue', () => ({ countWaitingAhead: vi.fn(async () => 2) }));
vi.mock('@/lib/data/patient-app-schedule', () => ({ livePatientQueueRow: vi.fn(), patientQueueDoc: vi.fn() }));
vi.mock('@/app/lib/patient-auth', async () => {
  const { NextResponse } = await import('next/server');
  return {
    verifyPatientAuth: vi.fn(),
    patientAuthError: () => NextResponse.json({ success: false, error: 'Not authenticated. Please login.' }, { status: 401 }),
  };
});

import { verifyPatientAuth } from '@/app/lib/patient-auth';
import { getSignInPatient } from '@/lib/data/patient-auth';
import { countWaitingAhead } from '@/lib/data/queue';
import { livePatientQueueRow, patientQueueDoc } from '@/lib/data/patient-app-schedule';
import { PATIENT_QUEUE_FIELDS } from '@/app/api/patients/me/_lib/queue-fields';
import { GET as getQueue } from '@/app/api/patients/me/queue/route';

const PATIENT_ID = '507f1f77bcf86cd799439033';
const TENANT_A = '507f1f77bcf86cd799439011';
const DOCTOR = '507f1f77bcf86cd799439044';

const row = { id: 'q1', tenantId: TENANT_A, status: 'waiting', doctorId: DOCTOR, priority: 2, queuedAt: new Date('2026-11-15T01:00:00Z') };
const doc = {
  _id: 'q1',
  tenantId: TENANT_A,
  queueNumber: 'A007',
  queueType: 'walk-in',
  status: 'waiting',
  awayReason: 'lab',
  checkedIn: false,
  qrCode: '{"q":"A007"}',
  queuedAt: row.queuedAt,
  estimatedWaitTime: 20,
  doctor: { _id: DOCTOR, firstName: 'Ana', lastName: 'Cruz' },
  room: { _id: 'r1', name: 'Room 2' },
  patient: PATIENT_ID,
  patientName: 'Juan Dela Cruz',
  priority: 2,
  notes: 'staff note',
  completionNotes: 'x',
  nextAction: 'billing',
  vitals: { bp: '120/80' },
  checkInMethod: 'kiosk',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient' } as any);
  vi.mocked(getSignInPatient).mockResolvedValue({ _id: PATIENT_ID, active: true, accountId: null, tenantIds: [TENANT_A] } as any);
});

describe('GET /api/patients/me/queue', () => {
  it('returns the whitelist and the place in the doctor’s line', async () => {
    vi.mocked(livePatientQueueRow).mockResolvedValue(row as any);
    vi.mocked(patientQueueDoc).mockResolvedValue(doc);

    const res = await getQueue(new NextRequest('http://localhost/api/patients/me/queue'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(livePatientQueueRow).toHaveBeenCalledWith({ patientIds: [PATIENT_ID], tenantIds: [TENANT_A] });
    expect(countWaitingAhead).toHaveBeenCalledWith(TENANT_A, { doctor: DOCTOR, priority: 2, queuedAt: row.queuedAt });
    expect(body.data.position).toBe(3);
    expect(Object.keys(body.data).sort()).toEqual([...PATIENT_QUEUE_FIELDS, 'position'].sort());
    for (const hidden of ['notes', 'priority', 'completionNotes', 'nextAction', 'vitals', 'patientName', 'checkInMethod']) {
      expect(body.data).not.toHaveProperty(hidden);
    }
  });

  it('no place while in consult; null when not in the queue', async () => {
    vi.mocked(livePatientQueueRow).mockResolvedValue({ ...row, status: 'in-progress' } as any);
    vi.mocked(patientQueueDoc).mockResolvedValue({ ...doc, status: 'in-progress' });
    let body = await (await getQueue(new NextRequest('http://localhost/api/patients/me/queue'))).json();
    expect(body.data.position).toBeNull();
    expect(countWaitingAhead).not.toHaveBeenCalled();

    vi.mocked(livePatientQueueRow).mockResolvedValue(null);
    body = await (await getQueue(new NextRequest('http://localhost/api/patients/me/queue'))).json();
    expect(body.data).toBeNull();
  });

  it('a tenantId outside the patient’s clinics is refused', async () => {
    const res = await getQueue(new NextRequest(`http://localhost/api/patients/me/queue?tenantId=${DOCTOR}`));
    expect(res.status).toBe(403);
    expect(livePatientQueueRow).not.toHaveBeenCalled();
  });
});
