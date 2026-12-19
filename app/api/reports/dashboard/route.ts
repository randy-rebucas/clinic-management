import { NextRequest, NextResponse } from 'next/server';
import { countClinicPatients } from '@/lib/data/patients';
import {
  activeDoctorCount,
  appointmentCount,
  dashboardAppointments,
  invoiceDashboardFigures,
  visitCount,
  type DashboardAppointment,
} from '@/lib/data/reports';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeInTz, dayRangeOffsetInTz } from '@/lib/tz';
import { periodRange } from '../_lib/report-range';

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'reports', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const period = searchParams.get('period') || 'today'; // today, week, month
    const tz = await getTenantTimezone(tenantId);

    const now = new Date();
    const dateRange = period === 'week'
      ? periodRange('weekly', tz, now)
      : period === 'month'
        ? periodRange('monthly', tz, now)
        : periodRange('daily', tz, now);

    const { start: todayStart, end: todayEnd } = dayRangeInTz(now, tz);
    const nextWeek = dayRangeOffsetInTz(7, now, tz).end;
    const [totalPatients, totalDoctors, todayAppointments, periodAppointments, periodVisits, money, recentAppointments, upcomingAppointments] =
      await Promise.all([
        countClinicPatients(tenantId),
        activeDoctorCount(tenantId),
        appointmentCount(tenantId, { start: todayStart, end: todayEnd, statuses: ['scheduled', 'confirmed'] }),
        appointmentCount(tenantId, { start: dateRange.start, end: dateRange.end }),
        visitCount(tenantId, dateRange.start, dateRange.end),
        invoiceDashboardFigures(tenantId, dateRange.start, dateRange.end),
        dashboardAppointments(tenantId, { from: todayStart, until: todayEnd, limit: 10 }),
        dashboardAppointments(tenantId, { after: todayEnd, until: nextWeek, statuses: ['scheduled', 'confirmed'], limit: 10 }),
      ]);
    const periodRevenue = money.revenue;
    const periodBilled = money.billed;
    const totalOutstanding = money.outstanding;
    const outstandingInvoiceCount = money.outstandingCount;
    const paymentMethodBreakdown = money.paymentsByMethod;
    const row = (apt: DashboardAppointment) => ({
      _id: apt._id,
      appointmentCode: apt.appointmentCode,
      patient: apt.patient ? `${apt.patient.firstName} ${apt.patient.lastName}` : 'Unknown',
      doctor: apt.doctor ? `Dr. ${apt.doctor.firstName} ${apt.doctor.lastName}` : 'TBD',
      date: apt.date,
      time: apt.time,
      status: apt.status,
    });

    return NextResponse.json({
      success: true,
      data: {
        period,
        dateRange: {
          start: dateRange.start.toISOString(),
          end: dateRange.end.toISOString(),
        },
        overview: {
          totalPatients,
          totalDoctors,
          todayAppointments,
          periodAppointments,
          periodVisits,
          periodRevenue: parseFloat(periodRevenue.toFixed(2)),
          periodBilled: parseFloat(periodBilled.toFixed(2)),
          totalOutstanding: parseFloat(totalOutstanding.toFixed(2)),
          outstandingInvoiceCount,
        },
        recentAppointments: recentAppointments.map(row),
        upcomingAppointments: upcomingAppointments.map(row),
        paymentMethodBreakdown,
        generatedAt: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error generating dashboard data:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to generate dashboard data' },
      { status: 500 }
    );
  }
}

