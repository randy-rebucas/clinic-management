import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn().mockResolvedValue({}), preloadSettings: vi.fn() }));
vi.mock('@/lib/sms', () => ({
  sendSMS: vi.fn(),
  smsSettled: (r: any) => !!r && r.success && !r.skipped,
}));
vi.mock('@/lib/email', () => ({ sendEmail: vi.fn(), escapeHtml: (s: unknown) => String(s ?? '') }));
vi.mock('@/lib/push-notifications', () => ({ sendPushToPatientDevices: vi.fn() }));
vi.mock('@/lib/data/appointments', () => ({
  appointmentsDueReminder: vi.fn(),
  claimAppointmentReminder: vi.fn(),
  settleAppointmentReminder: vi.fn(),
}));
vi.mock('@/lib/data/visits', () => ({
  followUpsDue: vi.fn(),
  claimFollowUpReminder: vi.fn(),
  settleFollowUpReminder: vi.fn(),
}));
vi.mock('@/lib/data/invoices', () => ({ getInvoice: vi.fn(), invoicesForReminders: vi.fn(), markReminderSent: vi.fn() }));
vi.mock('@/lib/data/prescriptions', () => ({ getPrescription: vi.fn(), addSentMarkers: vi.fn(), prescriptionsForCourseChecks: vi.fn() }));
vi.mock('@/lib/automations/shared', async (orig) => ({
  ...(await orig<typeof import('@/lib/automations/shared')>()),
  getTenantTimezone: vi.fn().mockResolvedValue('Asia/Manila'),
  forEachTenant: vi.fn(async (_id: unknown, fn: (t: unknown) => Promise<unknown>) => [
    { tenantId: TENANT, success: true, result: await fn(TENANT_INFO) },
  ]),
}));

import { appointmentsDueReminder, claimAppointmentReminder, settleAppointmentReminder } from '@/lib/data/appointments';
import { followUpsDue, claimFollowUpReminder, settleFollowUpReminder } from '@/lib/data/visits';
import { getInvoice } from '@/lib/data/invoices';
import { getPrescription } from '@/lib/data/prescriptions';
import { sendSMS } from '@/lib/sms';
import { sendEmail } from '@/lib/email';
import { sendPushToPatientDevices } from '@/lib/push-notifications';
import { processDayBeforeReminders } from '@/lib/automations/appointment-reminders';
import { sendPaymentReminder } from '@/lib/automations/payment-reminders';
import { sendRefillReminder } from '@/lib/automations/prescription-refills';

const TENANT = '507f1f77bcf86cd799439011';
const TENANT_INFO = { tenantId: TENANT, name: 'Clinic', timezone: 'Asia/Manila' };
const PATIENT = String('507f1f77bcf86cd799439031');
const APPT = String('507f1f77bcf86cd799439041');
const VISIT = String('507f1f77bcf86cd799439051');
const FOLLOWUP_APPT = String('507f1f77bcf86cd799439061');

/** A chainable query stub: chainable, resolves to `value`. */
const pushCall = (i = 0) => vi.mocked(sendPushToPatientDevices).mock.calls[i];

beforeEach(() => {
  vi.mocked(sendSMS).mockReset().mockResolvedValue({ success: true, sid: 'SM1' });
  vi.mocked(sendEmail).mockReset().mockResolvedValue({ success: true } as any);
  vi.mocked(sendPushToPatientDevices).mockReset().mockResolvedValue({ sent: true });
  vi.mocked(claimAppointmentReminder).mockReset().mockResolvedValue(true);
  vi.mocked(settleAppointmentReminder).mockReset().mockResolvedValue(undefined as any);
  vi.mocked(claimFollowUpReminder).mockReset().mockResolvedValue(true);
  vi.mocked(settleFollowUpReminder).mockReset().mockResolvedValue(undefined as any);
  vi.mocked(appointmentsDueReminder).mockReset().mockResolvedValue([]);
  vi.mocked(followUpsDue).mockReset().mockResolvedValue([]);
});

describe('day-before appointment reminder push', () => {
  const appointment = (patient: Record<string, unknown>) => ({
    _id: APPT,
    status: 'confirmed',
    appointmentDate: new Date('2026-10-31T02:00:00Z'),
    appointmentTime: '10:00',
    patient: { _id: PATIENT, firstName: 'Ana', ...patient },
    doctor: { firstName: 'Jose', lastName: 'Rizal' },
  });

  it('pushes without naming the doctor and marks the reminder sent', async () => {
    vi.mocked(appointmentsDueReminder).mockResolvedValue([appointment({ phone: '+639170000000' })] as any);
    const out = await processDayBeforeReminders(TENANT);

    expect(sendSMS).toHaveBeenCalledOnce();
    const [patientId, payload, options] = pushCall();
    expect(patientId).toBe(String(PATIENT));
    expect(payload.tag).toBe(`appointment-reminder-${APPT}`);
    expect(payload.body).not.toContain('Rizal');
    expect(String(options?.tenantId)).toBe(TENANT);
    expect(settleAppointmentReminder).toHaveBeenCalledWith(TENANT, String(APPT), true);
    expect(out.appointmentReminders[0]).toMatchObject({ success: true, pushed: true });
  });

  it('reaches a patient with no phone through the app', async () => {
    vi.mocked(appointmentsDueReminder).mockResolvedValue([appointment({})] as any);
    const out = await processDayBeforeReminders(TENANT);

    expect(sendSMS).not.toHaveBeenCalled();
    expect(settleAppointmentReminder).toHaveBeenCalledWith(TENANT, String(APPT), true);
    expect(out.appointmentReminders).toHaveLength(1);
  });

  it('still counts a delivered SMS when no device got the push', async () => {
    vi.mocked(sendPushToPatientDevices).mockResolvedValue({ sent: false });
    vi.mocked(appointmentsDueReminder).mockResolvedValue([appointment({ phone: '+639170000000' })] as any);
    await processDayBeforeReminders(TENANT);
    expect(settleAppointmentReminder).toHaveBeenCalledOnce();
    expect(settleAppointmentReminder).toHaveBeenCalledWith(TENANT, String(APPT), true);
  });

  it('gives the claim back when neither channel delivered', async () => {
    vi.mocked(sendPushToPatientDevices).mockRejectedValue(new Error('expo down'));
    vi.mocked(sendSMS).mockRejectedValue(new Error('sms down'));
    vi.mocked(appointmentsDueReminder).mockResolvedValue([appointment({ phone: '+639170000000' })] as any);
    const out = await processDayBeforeReminders(TENANT);

    // Not delivered: the claim is given back (sent = false) for the next run.
    expect(settleAppointmentReminder).toHaveBeenCalledOnce();
    expect(settleAppointmentReminder).toHaveBeenCalledWith(TENANT, String(APPT), false);
    expect(out.appointmentReminders[0]).toMatchObject({ success: false, error: 'sms down' });
  });
});

describe('follow-up visit reminder push', () => {
  it('points at the booked follow-up appointment when there is one', async () => {
    vi.mocked(followUpsDue).mockResolvedValue(
      [{ _id: String(VISIT), followUpDate: new Date('2026-10-31T02:00:00Z'), followUpAppointmentId: String(FOLLOWUP_APPT), patient: { _id: String(PATIENT) } }] as any
    );
    await processDayBeforeReminders(TENANT);

    const [, payload] = pushCall();
    expect(payload.tag).toBe(`followup-${VISIT}`);
    expect(payload.data).toEqual({ appointmentId: String(FOLLOWUP_APPT) });
    expect(settleFollowUpReminder).toHaveBeenCalledWith(TENANT, String(VISIT), true);
  });
});

describe('payment reminder push', () => {
  it('pushes the invoice without the amount and counts as sent', async () => {
    vi.mocked(getInvoice).mockResolvedValue({
      _id: APPT,
      invoiceNumber: 'INV-1',
      outstandingBalance: 1234.5,
      status: 'unpaid',
      createdAt: new Date('2026-10-01T00:00:00Z'),
      patient: { _id: PATIENT, firstName: 'Ana' },
    } as any);
    const out = await sendPaymentReminder({ invoiceId: APPT, tenantId: TENANT });

    expect(out).toEqual({ success: true, sent: true });
    const [, payload] = pushCall();
    expect(payload.tag).toBe(`invoice-${APPT}`);
    expect(payload.body).not.toMatch(/1234|INV-1/);
  });

  it('skips the push when asked to', async () => {
    vi.mocked(getInvoice).mockResolvedValue({ _id: APPT, outstandingBalance: 10, status: 'unpaid', createdAt: new Date(), patient: { _id: PATIENT } } as any);
    const out = await sendPaymentReminder({ invoiceId: APPT, tenantId: TENANT, sendPush: false });
    expect(sendPushToPatientDevices).not.toHaveBeenCalled();
    expect(out.sent).toBe(false);
  });
});

describe('prescription refill reminder push', () => {
  it('never names the medicine on the lock screen', async () => {
    vi.mocked(getPrescription).mockResolvedValue({
        _id: String(APPT),
        status: 'active',
        issuedAt: new Date(Date.now() - 29 * 24 * 60 * 60 * 1000),
        medications: [{ name: 'Sertraline', durationDays: 30 }],
        patient: { _id: String(PATIENT), firstName: 'Ana' },
      } as any);
    const out = await sendRefillReminder({ prescriptionId: APPT, tenantId: TENANT });

    expect(out).toEqual({ success: true, sent: true });
    const [, payload] = pushCall();
    expect(payload.tag).toBe(`prescription-refill-${APPT}`);
    expect(`${payload.title} ${payload.body}`).not.toContain('Sertraline');
  });
});
