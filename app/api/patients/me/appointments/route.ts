import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { withDoctorSummary } from '../../_lib/doctor-summary';
import { parsePagination, resolveTenantScope } from '../_lib/patient-scope';
import { linkedRecords } from '../_lib/linked-records';
import { activeSessionPatient } from '../_lib/owned-record';
import { patientAppointmentPage } from '@/lib/data/patient-app-schedule';
import type { AppointmentStatus } from '@/lib/data/appointments';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { withPatientTeleconsult } from '@/lib/teleconsult';

const APPOINTMENT_STATUSES = ['pending', 'scheduled', 'confirmed', 'rescheduled', 'no-show', 'completed', 'cancelled'];

/**
 * GET /api/patients/me/appointments
 * Returns a paginated list of the authenticated patient's appointments,
 * most recent first. Query params: page (default 1), limit (default 10,
 * max 50), status?, tenantId?
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);

  if (!session) return patientAuthError(request);

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const searchParams = request.nextUrl.searchParams;
    const { page, limit, skip } = parsePagination(searchParams, { defaultLimit: 10, maxLimit: 50 });
    const status = searchParams.get('status');
    if (status && !APPOINTMENT_STATUSES.includes(status)) {
      return NextResponse.json({ success: false, error: 'Invalid status.' }, { status: 400 });
    }

    // This person's records at every clinic (one per clinic when linked by phone).
    const linked = await linkedRecords(patient);
    const tenant = resolveTenantScope(linked.tenantIds, session, searchParams.get('tenantId'));
    if (!tenant.ok) return tenant.response;

    // Staff notes are internal; the patient sees `reason`.
    const { docs: appointments, total } = await patientAppointmentPage(
      { patientIds: linked.patientIds, tenantIds: tenant.scope },
      { status: (status as AppointmentStatus) || undefined, skip, limit }
    );

    // Video join links are computed per clinic time zone; the raw room never leaves the server.
    const zones = new Map<string, string>();
    for (const t of new Set(appointments.filter((a) => a.modality === 'teleconsult').map((a) => String(a.tenantId)))) {
      zones.set(t, await getTenantTimezone(t));
    }
    const displayName = patient.firstName;

    return NextResponse.json({
      success: true,
      data: appointments.map((a) => withPatientTeleconsult(withDoctorSummary(a), { tz: zones.get(String(a.tenantId)), displayName })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    logger.error('Error fetching patient appointments', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch appointments' }, { status: 500 });
  }
}
