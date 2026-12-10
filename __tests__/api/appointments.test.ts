import { describe, it, expect, beforeEach, vi } from 'vitest';
// Route work handed to after() runs inline: there is no request scope in unit tests.
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => fn() }));
import { POST } from '@/app/api/appointments/route';
import { NextRequest } from 'next/server';

const VALID_TENANT_ID = '507f1f77bcf86cd799439011';
const VALID_PATIENT_ID = '507f1f77bcf86cd799439012';
const VALID_DOCTOR_ID = '507f1f77bcf86cd799439013';
const VALID_APPT_ID = '507f1f77bcf86cd799439014';

vi.mock('@/app/lib/dal', () => ({
  verifySession: vi.fn(),
}));

vi.mock('@/app/lib/auth-helpers', () => ({
  unauthorizedResponse: vi.fn().mockReturnValue(new Response(JSON.stringify({ success: false }), { status: 401 })),
  requirePermission: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/mongodb', () => ({
  default: vi.fn(),
}));

vi.mock('@/lib/data/appointments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/appointments')>()),
  createAppointment: vi.fn(),
  patientAtClinic: vi.fn(),
  populateAppointments: vi.fn(async (_t: string, rows: any[]) => rows.map((r) => ({ _id: r.id, patient: { _id: r.patientId }, doctor: { _id: r.doctorId } }))),
}));

vi.mock('@/lib/data/doctors', () => ({
  doctorExists: vi.fn(),
}));

vi.mock('@/lib/webhook-model-hooks', () => ({
  appointmentCreatedWebhook: vi.fn(),
  appointmentStatusWebhook: vi.fn(),
}));


vi.mock('@/lib/clinic-timezone', () => ({
  getTenantTimezone: vi.fn().mockResolvedValue('Asia/Manila'),
}));

vi.mock('@/lib/appointment-booking', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/appointment-booking')>()),
  findDoctorConflict: vi.fn().mockResolvedValue(null),
  nextAppointmentCode: vi.fn().mockResolvedValue('APT-000001'),
  nextWalkInNumber: vi.fn().mockResolvedValue(1),
}));

vi.mock('@/lib/subscription-limits', () => ({
  checkSubscriptionLimit: vi.fn().mockResolvedValue({ allowed: true }),
}));

vi.mock('server-only', () => ({}));

vi.mock('@/lib/tenant', () => ({
  getTenantContext: vi.fn().mockResolvedValue({ tenantId: null }),
}));

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn().mockResolvedValue({
    generalSettings: { itemsPerPage: 20 },
    automationSettings: { autoInsuranceVerification: true },
    appointmentSettings: { defaultDuration: 30 },
  }),
}));

vi.mock('@/lib/automations/insurance-verification', () => ({
  autoVerifyInsuranceForAppointment: vi.fn().mockResolvedValue({ verified: true }),
}));

describe('Appointments API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('POST /api/appointments', () => {
    it('should return 401 if not authenticated', async () => {
      const { verifySession } = await import('@/app/lib/dal');
      vi.mocked(verifySession).mockResolvedValue(null);

      const request = new NextRequest('http://localhost:3000/api/appointments', {
        method: 'POST',
        body: JSON.stringify({}),
      });

      const response = await POST(request);
      expect(response.status).toBe(401);
    });

    it('should create appointment successfully', async () => {
      const { verifySession } = await import('@/app/lib/dal');
      const { createAppointment, patientAtClinic } = await import('@/lib/data/appointments');
      const { doctorExists } = await import('@/lib/data/doctors');

      vi.mocked(verifySession).mockResolvedValue({
        userId: VALID_PATIENT_ID,
        email: 'test@example.com',
        role: 'admin',
        tenantId: VALID_TENANT_ID,
      } as any);

      vi.mocked(doctorExists).mockResolvedValue(true);
      vi.mocked(patientAtClinic).mockResolvedValue(true);
      vi.mocked(createAppointment).mockResolvedValue({
        id: VALID_APPT_ID,
        tenantId: VALID_TENANT_ID,
        patientId: VALID_PATIENT_ID,
        doctorId: VALID_DOCTOR_ID,
        status: 'scheduled',
      } as any);

      const request = new NextRequest('http://localhost:3000/api/appointments', {
        method: 'POST',
        body: JSON.stringify({
          patient: VALID_PATIENT_ID,
          doctor: VALID_DOCTOR_ID,
          appointmentDate: '2026-10-20',
          appointmentTime: '09:00',
          status: 'scheduled',
          tenantId: '507f1f77bcf86cd7994390ff',
        }),
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(201);
      expect(data.success).toBe(true);
      expect(createAppointment).toHaveBeenCalled();
      // The session's clinic, never the tenantId in the body.
      const [tenantArg, created] = vi.mocked(createAppointment).mock.calls[0] as any;
      expect(tenantArg).toBe(VALID_TENANT_ID);
      expect(created.appointmentCode).toBe('APT-000001');
      expect(vi.mocked(patientAtClinic).mock.calls[0][0]).toBe(VALID_TENANT_ID);
      const { appointmentCreatedWebhook } = await import('@/lib/webhook-model-hooks');
      expect(appointmentCreatedWebhook).toHaveBeenCalled();
    });

    it('should trigger insurance verification if enabled', async () => {
      const { verifySession } = await import('@/app/lib/dal');
      const { createAppointment, patientAtClinic } = await import('@/lib/data/appointments');
      const { doctorExists } = await import('@/lib/data/doctors');
      const { autoVerifyInsuranceForAppointment } = await import('@/lib/automations/insurance-verification');

      vi.mocked(verifySession).mockResolvedValue({
        userId: VALID_PATIENT_ID,
        email: 'test@example.com',
        role: 'admin',
        tenantId: VALID_TENANT_ID,
      } as any);

      vi.mocked(doctorExists).mockResolvedValue(true);
      vi.mocked(patientAtClinic).mockResolvedValue(true);
      vi.mocked(createAppointment).mockResolvedValue({
        id: VALID_APPT_ID,
        tenantId: VALID_TENANT_ID,
        patientId: VALID_PATIENT_ID,
        doctorId: VALID_DOCTOR_ID,
        status: 'scheduled',
      } as any);

      const request = new NextRequest('http://localhost:3000/api/appointments', {
        method: 'POST',
        body: JSON.stringify({
          patient: VALID_PATIENT_ID,
          doctor: VALID_DOCTOR_ID,
          appointmentDate: '2026-10-20',
          appointmentTime: '09:00',
          status: 'scheduled',
        }),
      });

      await POST(request);
      // Flush microtasks to allow fire-and-forget async call to execute
      await new Promise<void>(resolve => setTimeout(resolve, 0));

      expect(autoVerifyInsuranceForAppointment).toHaveBeenCalled();
    });
  });
});
