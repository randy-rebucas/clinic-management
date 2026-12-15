import { describe, it, expect, beforeEach, vi } from 'vitest';
// Route work handed to after() runs inline: there is no request scope in unit tests.
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => fn() }));
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/logger', () => ({ default: { error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/audit', () => ({ createAuditLog: vi.fn() }));
vi.mock('@/lib/notify', () => ({ notifyStaff: vi.fn().mockResolvedValue({ recipients: 2, batchId: 'b' }) }));
vi.mock('@/lib/sms', () => ({ sendSMS: vi.fn().mockResolvedValue({ success: true }) }));
vi.mock('@/lib/emcr/activation', () => ({ requireActiveEmcr: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/clinic-timezone', () => ({ getTenantTimezone: vi.fn().mockResolvedValue('Asia/Manila') }));
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn().mockResolvedValue({ appointmentSettings: { defaultDuration: 30 } }) }));
vi.mock('@/lib/subscription-limits', () => ({ checkSubscriptionLimit: vi.fn().mockResolvedValue({ allowed: true }) }));
vi.mock('@/app/lib/patient-auth', async () => {
  const { NextResponse } = await import('next/server');
  return {
    verifyPatientAuth: vi.fn(),
    patientAuthError: () => NextResponse.json({ success: false, error: 'Not authenticated. Please login.' }, { status: 401 }),
  };
});
vi.mock('@/app/api/patients/me/_lib/linked-records', () => ({ linkedRecords: vi.fn() }));
vi.mock('@/lib/booking-slots', async (orig) => ({
  ...(await orig<typeof import('@/lib/booking-slots')>()),
  slotRejection: vi.fn().mockReturnValue(null),
}));
vi.mock('@/lib/appointment-booking', async (orig) => ({
  ...(await orig<typeof import('@/lib/appointment-booking')>()),
  findDoctorConflict: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/data/patient-auth', () => ({ getSignInPatient: vi.fn() }));
vi.mock('@/lib/data/doctors', () => ({ getDoctorHours: vi.fn() }));
vi.mock('@/lib/webhook-model-hooks', () => ({ appointmentStatusWebhook: vi.fn() }));
vi.mock('@/lib/data/patient-app-schedule', async () => ({
  activeDoctorUserIds: vi.fn(),
  bookingDoc: vi.fn(async ({ id, patientId, doctorId, ...row }: any) => ({ ...row, _id: id, doctor: doctorId, patient: { _id: patientId, firstName: 'Juan', lastName: 'Dela Cruz', phone: '09171234567' } })),
  cancelPatientAppointment: vi.fn(),
  patientAppointmentRow: vi.fn(),
  patientHasAppointmentAt: vi.fn(async () => false),
  reschedulePatientAppointment: vi.fn(),
  isSlotIndexViolation: (e: any) => e?.code === '23505',
}));

import { verifyPatientAuth } from '@/app/lib/patient-auth';
import { linkedRecords } from '@/app/api/patients/me/_lib/linked-records';
import { slotRejection } from '@/lib/booking-slots';
import { findDoctorConflict } from '@/lib/appointment-booking';
import { createAuditLog } from '@/lib/audit';
import { notifyStaff } from '@/lib/notify';
import { sendSMS } from '@/lib/sms';
import { getSignInPatient } from '@/lib/data/patient-auth';
import { getDoctorHours } from '@/lib/data/doctors';
import { appointmentStatusWebhook } from '@/lib/webhook-model-hooks';
import {
  activeDoctorUserIds,
  cancelPatientAppointment,
  patientAppointmentRow,
  patientHasAppointmentAt,
  reschedulePatientAppointment,
} from '@/lib/data/patient-app-schedule';
import { DELETE, PATCH } from '@/app/api/patients/appointments/[id]/route';

const TENANT = '507f1f77bcf86cd799439011';
const PATIENT = '507f1f77bcf86cd799439012';
const DOCTOR = '507f1f77bcf86cd799439013';
const APPT = '507f1f77bcf86cd799439014';
const GUARDIAN = '507f1f77bcf86cd799439015';
const DOCTOR_USER = '507f1f77bcf86cd799439016';

/** The stored row, as the booking route stores it: the clinic day at UTC midnight. */
const current = (over: Record<string, unknown> = {}): any => ({
  id: APPT,
  tenantId: TENANT,
  patientId: PATIENT,
  doctorId: DOCTOR,
  appointmentCode: 'APT-000042',
  appointmentDate: new Date('2027-01-15'),
  appointmentTime: '09:00',
  duration: 30,
  status: 'confirmed',
  modality: 'teleconsult',
  isWalkIn: false,
  notes: 'Staff note',
  ...over,
});

const findOneReturns = (appointment: unknown, patientClash = false) => {
  vi.mocked(patientAppointmentRow).mockResolvedValueOnce(appointment as any);
  vi.mocked(patientHasAppointmentAt).mockResolvedValueOnce(patientClash);
};
const updateReturns = (value: unknown) => {
  if (value instanceof Error) vi.mocked(reschedulePatientAppointment).mockRejectedValueOnce(value);
  else vi.mocked(reschedulePatientAppointment).mockResolvedValueOnce(value as any);
};

const call = (body: unknown, id = APPT) =>
  PATCH(
    new NextRequest(`http://localhost/api/patients/appointments/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) }
  );
const MOVE = { appointmentDate: '2027-01-16', appointmentTime: '10:00' };

describe('PATCH /api/patients/appointments/[id] (reschedule)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Queued per-call results must not leak from one test into the next.
    vi.mocked(patientAppointmentRow).mockReset();
    vi.mocked(reschedulePatientAppointment).mockReset();
    vi.mocked(patientHasAppointmentAt).mockReset().mockResolvedValue(false);
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT, email: 'p@x.y', type: 'patient' } as any);
    vi.mocked(getSignInPatient).mockResolvedValue({ _id: PATIENT, tenantIds: [TENANT] } as any);
    vi.mocked(linkedRecords).mockResolvedValue({ patientIds: [PATIENT], tenantIds: [TENANT] } as any);
    vi.mocked(getDoctorHours).mockResolvedValue({ id: DOCTOR, firstName: 'Ana', lastName: 'Cruz', status: 'active', schedule: [] } as any);
    vi.mocked(activeDoctorUserIds).mockResolvedValue([DOCTOR_USER]);
    vi.mocked(slotRejection).mockReturnValue(null);
    vi.mocked(findDoctorConflict).mockResolvedValue(null);
  });

  it('401 without a session', async () => {
    vi.mocked(verifyPatientAuth).mockResolvedValue(null);
    expect((await call(MOVE)).status).toBe(401);
  });

  it("404 for an appointment that isn't the patient's, looked up only among their records and clinics", async () => {
    findOneReturns(null);
    expect((await call(MOVE)).status).toBe(404);
    expect(patientAppointmentRow).toHaveBeenCalledWith([PATIENT], [TENANT], APPT);
    expect(reschedulePatientAppointment).not.toHaveBeenCalled();
  });

  it('400 for a closed appointment, as cancelling', async () => {
    findOneReturns(current({ status: 'cancelled' }));
    const res = await call(MOVE);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/already cancelled/);
  });

  it('400 once the appointment has started', async () => {
    findOneReturns(current({ appointmentDate: new Date('2020-01-15') }));
    expect((await call(MOVE)).status).toBe(400);
    expect(reschedulePatientAppointment).not.toHaveBeenCalled();
  });

  it('400 for a slot the booking form could not have offered', async () => {
    findOneReturns(current());
    vi.mocked(slotRejection).mockReturnValue('off-grid');
    const res = await call(MOVE);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('SLOT_OFF_GRID');
  });

  it('409 when the doctor is taken then, ignoring the appointment being moved', async () => {
    findOneReturns(current());
    vi.mocked(findDoctorConflict).mockResolvedValue({ _id: 'other' } as any);
    expect((await call(MOVE)).status).toBe(409);
    const opts = vi.mocked(findDoctorConflict).mock.calls[0][0];
    expect(String(opts.excludeId)).toBe(APPT);
    expect(String(opts.doctorId)).toBe(String(DOCTOR));
    expect(opts).toMatchObject({ appointmentDate: '2027-01-16', appointmentTime: '10:00', duration: 30 });
  });

  it('409 when the patient already has another appointment then', async () => {
    findOneReturns(current(), true);
    const res = await call(MOVE);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/already have an appointment/);
  });

  it('409 when the unique slot index catches a race', async () => {
    findOneReturns(current());
    updateReturns(Object.assign(new Error('dup'), { code: '23505' }));
    expect((await call(MOVE)).status).toBe(409);
  });

  it('409 when the appointment changed meanwhile', async () => {
    findOneReturns(current());
    updateReturns(null);
    expect((await call(MOVE)).status).toBe(409);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('moves the same appointment, keeps its visit type, and tells the clinic', async () => {
    vi.mocked(verifyPatientAuth).mockResolvedValue({
      patientId: String(PATIENT), guardianId: GUARDIAN, email: 'g@x.y', type: 'patient',
    } as any);
    findOneReturns(current());
    const moved = current({ appointmentDate: new Date('2027-01-16'), appointmentTime: '10:00', status: 'pending' });
    updateReturns(moved);

    const res = await call(MOVE);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data._id).toBe(APPT);
    expect(body.data.notes).toBeUndefined();

    const [tenantId, id, from, to] = vi.mocked(reschedulePatientAppointment).mock.calls[0];
    expect([tenantId, id]).toEqual([TENANT, APPT]);
    expect(from).toEqual({ appointmentDate: new Date('2027-01-15'), appointmentTime: '09:00' });
    expect(to.appointmentTime).toBe('10:00');
    expect(to.appointmentDate.toISOString()).toBe('2027-01-16T00:00:00.000Z');
    expect(to.note).toMatch(/^Rescheduled by patient from Fri, Jan 15 at 09:00 to Sat, Jan 16 at 10:00/);
    expect(appointmentStatusWebhook).toHaveBeenCalledWith([{ id: APPT, previous: 'confirmed' }]);

    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      userId: GUARDIAN,
      userRole: 'patient',
      action: 'update',
      resource: 'appointment',
      resourceId: APPT,
      dataSubject: PATIENT,
      description: expect.stringContaining('(by a family member)'),
      changes: expect.arrayContaining([
        { field: 'appointmentTime', oldValue: '09:00', newValue: '10:00' },
        { field: 'status', oldValue: 'confirmed', newValue: 'pending' },
      ]),
    }));
    expect(notifyStaff).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT,
      audience: { roles: ['admin', 'owner', 'receptionist'], userIds: [DOCTOR_USER] },
      type: 'appointment',
      actionUrl: `/appointments/${APPT}`,
    }));
    expect(activeDoctorUserIds).toHaveBeenCalledWith(TENANT, DOCTOR);
    expect(sendSMS).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('has been moved to') }));
    expect(vi.mocked(sendSMS).mock.calls[0][0].message).toContain('video visit');
  });

  it('asking for the slot it already has is a no-op success (a retry after a lost reply)', async () => {
    findOneReturns(current());
    const res = await call({ appointmentDate: '2027-01-15', appointmentTime: '09:00' });
    expect(res.status).toBe(200);
    expect(reschedulePatientAppointment).not.toHaveBeenCalled();
    expect(notifyStaff).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('400 for a malformed time', async () => {
    expect((await call({ appointmentDate: '2027-01-16', appointmentTime: '10am' })).status).toBe(400);
  });
});

describe('DELETE /api/patients/appointments/[id] (cancel)', () => {
  const cancel = (id = APPT) =>
    DELETE(new NextRequest(`http://localhost/api/patients/appointments/${id}`, { method: 'DELETE' }), {
      params: Promise.resolve({ id }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(patientAppointmentRow).mockReset();
    vi.mocked(cancelPatientAppointment).mockReset();
    vi.mocked(verifyPatientAuth).mockResolvedValue({ patientId: PATIENT, email: 'p@x.y', type: 'patient' } as any);
    vi.mocked(getSignInPatient).mockResolvedValue({ _id: PATIENT, tenantIds: [TENANT], firstName: 'Juan', lastName: 'Reyes' } as any);
    vi.mocked(linkedRecords).mockResolvedValue({ patientIds: [PATIENT], tenantIds: [TENANT] } as any);
    vi.mocked(activeDoctorUserIds).mockResolvedValue([DOCTOR_USER]);
  });

  it('cancels only while still open, then logs it and tells the front desk and the doctor', async () => {
    vi.mocked(patientAppointmentRow).mockResolvedValueOnce(current());
    vi.mocked(cancelPatientAppointment).mockResolvedValueOnce(current({ status: 'cancelled' }));

    const res = await cancel();
    expect(res.status).toBe(200);
    const [tenantId, id, note] = vi.mocked(cancelPatientAppointment).mock.calls[0];
    expect([tenantId, id]).toEqual([TENANT, APPT]);
    expect(note).toMatch(/^Cancelled by patient on /);
    expect(appointmentStatusWebhook).toHaveBeenCalledWith([{ id: APPT, previous: 'confirmed' }]);
    // The staff notice runs in after(): let its lookups settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ resource: 'appointment', changes: [{ field: 'status', oldValue: 'confirmed', newValue: 'cancelled' }] })
    );
    expect(notifyStaff).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Appointment cancelled by patient',
        audience: expect.objectContaining({ userIds: [DOCTOR_USER] }),
      })
    );
  });

  it('409 when staff closed the appointment meanwhile (never overwrites completed or no-show)', async () => {
    vi.mocked(patientAppointmentRow).mockResolvedValueOnce(current());
    vi.mocked(cancelPatientAppointment).mockResolvedValueOnce(null);

    expect((await cancel()).status).toBe(409);
    expect(createAuditLog).not.toHaveBeenCalled();
    expect(notifyStaff).not.toHaveBeenCalled();
  });

  it('400 for an appointment already closed', async () => {
    vi.mocked(patientAppointmentRow).mockResolvedValueOnce(current({ status: 'no-show' }));
    expect((await cancel()).status).toBe(400);
    expect(cancelPatientAppointment).not.toHaveBeenCalled();
  });
});
