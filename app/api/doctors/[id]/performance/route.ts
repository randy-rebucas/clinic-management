import { NextRequest, NextResponse } from 'next/server';
import { getDoctor, setDoctorPerformanceMetrics } from '@/lib/data/doctors';
import { doctorAppointmentStatusCounts } from '@/lib/data/doctor-stats';
import { requirePermission } from '@/app/lib/auth-helpers';
import {
  requireTenantSession,
  isTenantSessionError,
  isValidId,
  notFound,
} from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { parseDateParam } from '@/app/api/reports/_lib/report-range';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'doctors', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Doctor');
    const searchParams = request.nextUrl.searchParams;
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');
    const tz = await getTenantTimezone(tenantId);
    const start = parseDateParam(startDate, tz, 'start');
    const end = parseDateParam(endDate, tz, 'end');
    if ((startDate && !start) || (endDate && !end)) {
      return NextResponse.json({ success: false, error: 'Invalid date range' }, { status: 400 });
    }

    const doctor = await getDoctor(tenantId, id);
    if (!doctor) {
      return notFound('Doctor');
    }

    const byStatus = await doctorAppointmentStatusCounts(tenantId, String(doctor._id), { start, end });
    const countOf = (status: string) => byStatus[status] || 0;

    const totalAppointments = Object.values(byStatus).reduce((sum, n) => sum + n, 0);
    const completedAppointments = countOf('completed');
    const cancelledAppointments = countOf('cancelled');
    const noShowAppointments = countOf('no-show');

    // Calculate completion rate
    const completionRate = totalAppointments > 0 
      ? (completedAppointments / totalAppointments) * 100 
      : 0;

    // Calculate cancellation rate
    const cancellationRate = totalAppointments > 0 
      ? (cancelledAppointments / totalAppointments) * 100 
      : 0;

    // Calculate no-show rate
    const noShowRate = totalAppointments > 0 
      ? (noShowAppointments / totalAppointments) * 100 
      : 0;

    // Update doctor's performance metrics
    await setDoctorPerformanceMetrics(tenantId, doctor._id, {
      totalAppointments,
      completedAppointments,
      cancelledAppointments,
      noShowAppointments,
    });

    return NextResponse.json({
      success: true,
      data: {
        doctor: {
          _id: doctor._id,
          name: `${doctor.firstName} ${doctor.lastName}`,
          specialization: doctor.specializationId?.name || 'Unknown',
        },
        metrics: {
          totalAppointments,
          completedAppointments,
          cancelledAppointments,
          noShowAppointments,
          completionRate: Math.round(completionRate * 100) / 100,
          cancellationRate: Math.round(cancellationRate * 100) / 100,
          noShowRate: Math.round(noShowRate * 100) / 100,
        },
        period: {
          startDate: startDate || null,
          endDate: endDate || null,
        },
      },
    });
  } catch (error: any) {
    console.error('Error fetching performance:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch performance data' },
      { status: 500 }
    );
  }
}

