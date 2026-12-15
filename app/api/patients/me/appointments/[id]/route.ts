import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { ownedRecordContext, isOwnedRecordError, recordNotFound } from '../../_lib/owned-record';
import { withDoctorSummary } from '../../../_lib/doctor-summary';
import { patientAppointment } from '@/lib/data/patient-app-schedule';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { withPatientTeleconsult } from '@/lib/teleconsult';

/**
 * GET /api/patients/me/appointments/[id]
 * One of the authenticated patient's appointments.
 * Cancel with DELETE /api/patients/appointments/[id].
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const ctx = await ownedRecordContext(request, id, 'Appointment');
    if (isOwnedRecordError(ctx)) return ctx;

    // Staff notes are internal; the patient sees `reason`.
    const appointment = await patientAppointment(ctx.scope, ctx.id);
    if (!appointment) return recordNotFound('Appointment');

    const tz = appointment.modality === 'teleconsult' && appointment.tenantId ? await getTenantTimezone(String(appointment.tenantId)) : undefined;
    return NextResponse.json({ success: true, data: withPatientTeleconsult(withDoctorSummary(appointment), { tz }) });
  } catch (error) {
    logger.error('Error fetching patient appointment detail', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch appointment' }, { status: 500 });
  }
}
