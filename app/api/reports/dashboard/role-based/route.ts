import { NextRequest, NextResponse } from 'next/server';
import { getSettings } from '@/lib/settings';
import { getPermissionChecker } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { countClinicPatients } from '@/lib/data/patients';
import {
  activeDoctorCount,
  appointmentCount,
  appointmentStatusMix,
  dashboardAppointments,
  dashboardTrend,
  doctorProfileOf,
  invoiceDashboardFigures,
  invoiceStatusSummary,
  providerVisits,
  visitCount,
  type WorkScope,
} from '@/lib/data/reports';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { dayRangeInTz, dayRangeOffsetInTz, formatInTz } from '@/lib/tz';
import { periodRange } from '../../_lib/report-range';

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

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

    // One checker for all eight: the React cache() that dedupes the permission query is only
    // documented to work within a render, which a route handler isn't, so separate
    // hasPermission calls may each query.
    const can = await getPermissionChecker(session).catch((error) => {
      console.error('Error checking permission:', error);
      return () => false;
    });
    const canViewPatients = can('patients', 'read');
    const canViewAppointments = can('appointments', 'read');
    const canViewVisits = can('visits', 'read');
    const canViewInvoices = can('invoices', 'read');
    const canViewDoctors = can('doctors', 'read');
    const canViewPrescriptions = can('prescriptions', 'read');
    const canViewLabResults = can('lab-results', 'read');
    const canViewReports = can('reports', 'read');

    const overview: any = {};
    const data: any = {
      period,
      dateRange: {
        start: dateRange.start.toISOString(),
        end: dateRange.end.toISOString(),
      },
      overview,
      permissions: {
        canViewPatients,
        canViewAppointments,
        canViewVisits,
        canViewInvoices,
        canViewDoctors,
        canViewPrescriptions,
        canViewLabResults,
        canViewReports,
      },
    };

    const promises: Promise<Record<string, number>>[] = [];

    if (canViewPatients) {
      promises.push(countClinicPatients(tenantId).then((count) => ({ totalPatients: count })));
    }

    if (canViewDoctors) {
      promises.push(activeDoctorCount(tenantId).then((count) => ({ totalDoctors: count })));
    }

    if (canViewAppointments) {
      promises.push(
        appointmentCount(tenantId, { start: todayStart, end: todayEnd, statuses: ['scheduled', 'confirmed'] }).then((count) => ({ todayAppointments: count })),
        appointmentCount(tenantId, { start: dateRange.start, end: dateRange.end }).then((count) => ({ periodAppointments: count }))
      );
    }

    if (canViewVisits) {
      promises.push(visitCount(tenantId, dateRange.start, dateRange.end).then((count) => ({ periodVisits: count })));
    }

    let paymentMethodBreakdown: Record<string, number> = {};

    if (canViewInvoices) {
      promises.push(
        invoiceDashboardFigures(tenantId, dateRange.start, dateRange.end).then((m) => {
          paymentMethodBreakdown = m.paymentsByMethod;
          return {
            periodRevenue: m.revenue,
            periodBilled: m.billed,
            totalOutstanding: m.outstanding,
            outstandingInvoiceCount: m.outstandingCount,
          };
        })
      );
    }

    const results = await Promise.all(promises);
    results.forEach(result => {
      Object.assign(overview, result);
    });

    overview.totalPatients = overview.totalPatients || 0;
    overview.totalDoctors = overview.totalDoctors || 0;
    overview.todayAppointments = overview.todayAppointments || 0;
    overview.periodAppointments = overview.periodAppointments || 0;
    overview.periodVisits = overview.periodVisits || 0;
    overview.periodRevenue = parseFloat((overview.periodRevenue || 0).toFixed(2));
    overview.periodBilled = parseFloat((overview.periodBilled || 0).toFixed(2));
    overview.totalOutstanding = parseFloat((overview.totalOutstanding || 0).toFixed(2));
    overview.outstandingInvoiceCount = overview.outstandingInvoiceCount || 0;

    const name = (p: { firstName?: string | null; lastName?: string | null } | null, fallback: string, prefix = '') =>
      p ? `${prefix}${p.firstName} ${p.lastName}` : fallback;

    if (canViewAppointments) {
      const nextWeek = dayRangeOffsetInTz(7, now, tz).end;
      const upcomingAppointments = await dashboardAppointments(tenantId, {
        after: todayEnd,
        until: nextWeek,
        statuses: ['scheduled', 'confirmed'],
        limit: 10,
      });

      data.upcomingAppointments = upcomingAppointments.map((apt) => ({
        _id: apt._id,
        appointmentCode: apt.appointmentCode,
        patient: name(apt.patient, 'Unknown'),
        doctor: name(apt.doctor, 'TBD', 'Dr. '),
        date: apt.date,
        time: apt.time,
        status: apt.status,
      }));
    } else {
      data.upcomingAppointments = [];
    }

    data.paymentMethodBreakdown = paymentMethodBreakdown;

    const doctorProfileId = session.role === 'doctor' ? await doctorProfileOf(tenantId, session.userId) : null;

    if (session.role === 'doctor') {
      if (doctorProfileId) {
        const myVisits = await providerVisits(tenantId, session.userId, dateRange.start, dateRange.end, 5);
        data.myVisits = myVisits.map((visit) => ({
          _id: visit._id,
          patient: name(visit.patient, 'Unknown'),
          date: visit.date,
          diagnosis: visit.diagnosis || 'N/A',
        }));
      } else {
        console.warn(`Doctor user ${session.userId} is missing doctorProfile reference. Dashboard will not show personal visits.`);
        data.myVisits = [];
      }
    }

    if (session.role === 'accountant') {
      const rows = await invoiceStatusSummary(tenantId, dateRange.start, dateRange.end);
      const byStatus = (status: string) => rows.find((r) => r.status === status);

      data.financialSummary = {
        totalInvoices: rows.reduce((sum, r) => sum + r.count, 0),
        paidInvoices: byStatus('paid')?.count || 0,
        unpaidInvoices: byStatus('unpaid')?.count || 0,
        partialInvoices: byStatus('partial')?.count || 0,
        totalPaid: byStatus('paid')?.totalPaid || 0,
        totalUnpaid: byStatus('unpaid')?.outstanding || 0,
      };
    }

    // ---------------------------------------------------------------------
    // Chart data: daily trend, today's schedule board, appointment status mix
    // ---------------------------------------------------------------------
    const isDoctor = session.role === 'doctor';
    // A doctor's charts are their own work; everyone else sees the clinic.
    const scope: WorkScope = isDoctor ? { kind: 'doctor', userId: session.userId, doctorProfileId } : { kind: 'clinic' };

    // "Today" charts look back 14 days so there is a shape to read; week/month show the whole period.
    const trendWindow = period === 'today'
      ? { start: dayRangeOffsetInTz(-13, now, tz).start, end: todayEnd }
      : dateRange;
    const dayKeys: string[] = [];
    for (let t = trendWindow.start.getTime() + 12 * 3600_000; t <= trendWindow.end.getTime(); t += 24 * 3600_000) {
      const key = formatInTz(new Date(t), 'yyyy-MM-dd', tz);
      if (dayKeys[dayKeys.length - 1] !== key) dayKeys.push(key);
    }
    const [trend, statusMix] = await Promise.all([
      dashboardTrend(tenantId, tz, trendWindow.start, trendWindow.end, {
        scope,
        appointments: canViewAppointments,
        visits: canViewVisits,
        money: canViewInvoices && !isDoctor,
      }),
      canViewAppointments ? appointmentStatusMix(tenantId, dateRange.start, dateRange.end, scope) : Promise.resolve({} as Record<string, number>),
    ]);
    const appts = trend.appointments;
    const visits = trend.visits;
    const collected = trend.collected;
    const billed = trend.billed;
    const todayKey = formatInTz(now, 'yyyy-MM-dd', tz);
    data.trend = {
      today: todayKey,
      days: dayKeys.map((date) => ({
        date,
        appointments: appts.get(date) || 0,
        visits: visits.get(date) || 0,
        collected: Math.round((collected.get(date) || 0) * 100) / 100,
        billed: Math.round((billed.get(date) || 0) * 100) / 100,
      })),
    };
    data.statusMix = Object.fromEntries(Object.entries(statusMix).map(([k, v]) => [k || 'unknown', v]));

    if (canViewAppointments) {
      const settings = await getSettings(tenantId).catch(() => null);
      const weekday = formatInTz(now, 'EEEE', tz).toLowerCase();
      const hours = (settings as any)?.businessHours?.find((h: any) => h.day === weekday);
      const defaultDuration = (settings as any)?.appointmentSettings?.defaultDuration || 30;

      const schedule = await dashboardAppointments(tenantId, { from: todayStart, until: todayEnd, scope, limit: 200 });

      data.todaySchedule = {
        open: hours && !hours.closed ? hours.open : null,
        close: hours && !hours.closed ? hours.close : null,
        closedToday: Boolean(hours?.closed),
        now: formatInTz(now, 'HH:mm', tz),
        appointments: schedule.map((apt) => ({
          _id: apt._id,
          time: apt.time,
          duration: apt.duration || defaultDuration,
          status: apt.status,
          patient: name(apt.patient, 'Unknown'),
          doctorId: apt.doctor?._id ?? null,
          doctor: name(apt.doctor, 'Unassigned', 'Dr. '),
        })),
      };
    }

    data.generatedAt = new Date().toISOString();

    return NextResponse.json({
      success: true,
      data,
    });
  } catch (error: any) {
    console.error('Error generating role-based dashboard data:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to generate dashboard data' },
      { status: 500 }
    );
  }
}
