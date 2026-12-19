import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getTableColumns, type Table } from 'drizzle-orm';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/logger', () => ({ default: { error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/audit', () => ({ recordPatientRefused: vi.fn(), createAuditLog: vi.fn() }));
vi.mock('@/lib/emcr/activation', () => ({ requireActiveEmcr: vi.fn(async () => null) }));
vi.mock('@/lib/data/patient-auth', () => ({ getSignInPatient: vi.fn(), loginGroupRecords: vi.fn().mockResolvedValue([]) }));
vi.mock('@/lib/data/patient-app-records', () => ({
  patientPrescriptionPage: vi.fn(),
  patientInvoicePage: vi.fn(),
  patientOutstandingSummary: vi.fn(),
}));
vi.mock('@/app/lib/patient-auth', async () => {
  const { NextResponse } = await import('next/server');
  return {
    verifyPatientAuth: vi.fn(),
    patientAuthError: () => NextResponse.json({ success: false, error: 'Not authenticated. Please login.' }, { status: 401 }),
  };
});

import { verifyPatientAuth } from '@/app/lib/patient-auth';
import { getSignInPatient } from '@/lib/data/patient-auth';
import { patientInvoicePage, patientOutstandingSummary, patientPrescriptionPage } from '@/lib/data/patient-app-records';
import { invoiceDoc } from '@/lib/data/invoices';
import { prescriptionDoc } from '@/lib/data/prescriptions';
import { invoiceDiscounts, invoiceItems, invoicePayments, invoices, prescriptionDispenses, prescriptionMedications, prescriptions } from '@/lib/db/schema';
import { PATIENT_PRESCRIPTION_SELECT } from '@/app/api/patients/me/_lib/prescription-fields';
import { PATIENT_INVOICE_SELECT } from '@/app/api/patients/me/_lib/invoice-fields';
import { PATIENT_QUEUE_FIELDS, toPatientQueueEntry } from '@/app/api/patients/me/_lib/queue-fields';
import { PATIENT_LAB_RESULT_HIDDEN, toPatientLabResult } from '@/app/api/patients/me/_lib/lab-result-fields';
import { GET as listInvoices } from '@/app/api/patients/me/invoices/route';
import { GET as listPrescriptions } from '@/app/api/patients/me/prescriptions/route';

const PATIENT_ID = '507f1f77bcf86cd799439033';
const TENANT_A = '507f1f77bcf86cd799439011';
const SCOPE = { patientIds: [PATIENT_ID], tenantIds: [TENANT_A] };

/** A row of `table` with every column set, so the doc builders emit every field they can. */
const fullRow = (table: Table): any => Object.fromEntries(Object.keys(getTableColumns(table)).map((k) => [k, 'x']));

/** A dotted path on a doc, following arrays of subdocuments and nested objects. */
function hasPath(doc: Record<string, any>, path: string): boolean {
  const [head, ...rest] = path.split('.');
  if (!(head in doc)) return false;
  if (!rest.length) return true;
  const value = Array.isArray(doc[head]) ? doc[head][0] : doc[head];
  return !!value && typeof value === 'object' && hasPath(value, rest.join('.'));
}

/** Every field the patient API could read: the Postgres doc builders on fully populated rows. */
const FULL_PRESCRIPTION = prescriptionDoc(fullRow(prescriptions), [fullRow(prescriptionMedications)], [fullRow(prescriptionDispenses)]);
const FULL_INVOICE = invoiceDoc(fullRow(invoices), {
  items: [fullRow(invoiceItems)],
  discounts: [fullRow(invoiceDiscounts)],
  payments: [fullRow(invoicePayments)],
});

const fields = (projection: string) => projection.split(/\s+/).filter(Boolean);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT_ID, type: 'patient' } as any);
  vi.mocked(getSignInPatient).mockResolvedValue({ _id: PATIENT_ID, active: true, accountId: null, tenantIds: [TENANT_A] } as any);
});

describe('patient prescription fields', () => {
  it('lists only fields the record has', () => {
    for (const f of fields(PATIENT_PRESCRIPTION_SELECT)) expect(hasPath(FULL_PRESCRIPTION, f), f).toBe(true);
  });

  it('keeps what eMCR reads and leaves staff-only data out', () => {
    const select = fields(PATIENT_PRESCRIPTION_SELECT);
    for (const f of ['prescriptionCode', 'status', 'issuedAt', 'notes', 'prescribedBy', 'visit', 'createdAt', 'medications.name',
      'medications.frequency', 'medications.durationDays', 'medications.instructions', 'pharmacyDispenses.pharmacyName',
      'pharmacyDispenses.dispensedAt']) {
      expect(select).toContain(f);
    }
    for (const f of select) {
      expect(f).not.toMatch(/^(digitalSignature|drugInteractions|copies|contentAuthor|archived|expiryWarningsSent|refillRemindersSent|lastMedicationReminderSlot)/);
      expect(f).not.toMatch(/^pharmacyDispenses\.(dispensedBy|notes|trackingNumber)/);
    }
  });

  it('the list route applies the whitelist', async () => {
    vi.mocked(patientPrescriptionPage).mockResolvedValue({
      docs: [
        {
          _id: 'r1',
          status: 'active',
          prescribedBy: { _id: 'u1', name: 'Dr. A' },
          digitalSignature: { signatureData: 'x' },
          drugInteractions: [],
          medications: [{ name: 'Amoxicillin', medicineId: 'm1', calculatedDosage: { x: 1 } }],
          pharmacyDispenses: [{ pharmacyName: 'P', dispensedBy: 'u2', notes: 'n' }],
        },
      ],
      total: 1,
    });
    const res = await listPrescriptions(new NextRequest('http://localhost/api/patients/me/prescriptions'));
    expect(res.status).toBe(200);
    expect(patientPrescriptionPage).toHaveBeenCalledWith(SCOPE, { skip: 0, limit: 10 });
    expect((await res.json()).data).toEqual([
      {
        _id: 'r1',
        status: 'active',
        prescribedBy: { _id: 'u1', name: 'Dr. A' },
        medications: [{ name: 'Amoxicillin' }],
        pharmacyDispenses: [{ pharmacyName: 'P' }],
      },
    ]);
  });
});

describe('patient invoice fields', () => {
  it('lists only fields the record has', () => {
    for (const f of fields(PATIENT_INVOICE_SELECT)) expect(hasPath(FULL_INVOICE, f), f).toBe(true);
  });

  it('keeps what eMCR reads and leaves staff-only data out', () => {
    const select = fields(PATIENT_INVOICE_SELECT);
    for (const f of ['invoiceNumber', 'items.description', 'items.total', 'subtotal', 'discounts.amount', 'tax', 'total',
      'payments.method', 'payments.amount', 'payments.date', 'payments.receiptNo', 'status', 'createdAt']) {
      expect(select).toContain(f);
    }
    for (const f of select) {
      expect(f).not.toMatch(/^(professionalFee|payLinks|paymentClaims|philhealth|insurance|billedTo|paymentRemindersSent|createdBy|taxBreakdown)/);
      expect(f).not.toMatch(/^payments\.(processedBy|notes|accountId)/);
      expect(f).not.toMatch(/^discounts\.(appliedBy|idNumber)/);
      expect(f).not.toMatch(/^bir\.(issuedBy|lockAt)/);
    }
  });

  it('the list route applies the whitelist and sums open balances in the database', async () => {
    vi.mocked(patientInvoicePage).mockResolvedValue({
      docs: [{ _id: 'i1', status: 'unpaid', total: 500, professionalFee: 100, payLinks: [{ checkoutId: 'c' }], payments: [{ amount: 1, processedBy: 'u' }] }],
      total: 1,
    });
    vi.mocked(patientOutstandingSummary).mockResolvedValue({ outstandingBalance: 650, unpaidCount: 2 });

    const res = await listInvoices(new NextRequest('http://localhost/api/patients/me/invoices?status=paid'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toEqual([{ _id: 'i1', status: 'unpaid', total: 500, payments: [{ amount: 1 }] }]);
    expect(body.summary).toEqual({ outstandingBalance: 650, unpaidCount: 2 });
    expect(patientInvoicePage).toHaveBeenCalledWith(SCOPE, { skip: 0, limit: 10, status: 'paid' });
    // The summary ignores the list's status filter.
    expect(patientOutstandingSummary).toHaveBeenCalledWith(SCOPE);
  });

  it('reports a zero summary when nothing is owed', async () => {
    vi.mocked(patientInvoicePage).mockResolvedValue({ docs: [], total: 0 });
    vi.mocked(patientOutstandingSummary).mockResolvedValue({ outstandingBalance: 0, unpaidCount: 0 });
    const body = await (await listInvoices(new NextRequest('http://localhost/api/patients/me/invoices'))).json();
    expect(body.summary).toEqual({ outstandingBalance: 0, unpaidCount: 0 });
  });
});

describe('patient queue entry', () => {
  const entry = {
    _id: 'q1',
    tenantId: TENANT_A,
    queueNumber: 'A007',
    queueType: 'walk-in',
    status: 'waiting',
    awayReason: null,
    checkedIn: false,
    qrCode: '{"q":"A007"}',
    queuedAt: new Date('2026-11-15T01:00:00Z'),
    estimatedWaitTime: 20,
    doctor: { _id: 'd1', firstName: 'Ana', lastName: 'Cruz' },
    room: { name: 'Room 2' },
    patientName: 'Juan Dela Cruz',
    priority: 2,
    notes: 'staff note',
    completionNotes: 'x',
    nextAction: 'billing',
    vitals: { bp: '120/80' },
    checkInMethod: 'kiosk',
  };

  it('returns only the eMCR QueueEntry fields', () => {
    const view = toPatientQueueEntry(entry, 3);
    expect(Object.keys(view).sort()).toEqual([...PATIENT_QUEUE_FIELDS, 'position'].sort());
    expect(view).toMatchObject({ queueNumber: 'A007', position: 3, room: { name: 'Room 2' } });
  });
});

describe('patient lab result fields', () => {
  it('hides staff and file-location fields', () => {
    const hidden = fields(PATIENT_LAB_RESULT_HIDDEN);
    for (const f of ['-thirdPartyLab', '-attachments.url', '-attachments.gridFsId', '-attachments.uploadedBy', '-attachments.notes',
      '-orderedBy', '-performedBy', '-reviewedBy', '-receivedBy', '-notificationSent', '-notificationAttempts']) {
      expect(hidden).toContain(f);
    }
  });

  it('withholds values until the lab has completed the request', () => {
    const base = { _id: 'l1', results: { hb: 9.1 }, abnormalFlags: { hb: 'low' }, interpretation: 'pending', referenceRanges: { hb: '12-16' } };
    for (const status of ['ordered', 'in-progress', 'cancelled']) {
      expect(toPatientLabResult({ ...base, status })).toMatchObject({ results: null, abnormalFlags: null, referenceRanges: { hb: '12-16' } });
    }
    for (const status of ['completed', 'reviewed']) {
      expect(toPatientLabResult({ ...base, status })).toMatchObject({ results: { hb: 9.1 }, abnormalFlags: { hb: 'low' } });
    }
  });
});
