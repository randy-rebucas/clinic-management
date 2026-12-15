import { NextRequest, NextResponse, after } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { createAuditLog } from '@/lib/audit';
import { getAppointmentRow } from '@/lib/data/appointments';
import { doctorExists } from '@/lib/data/doctors';
import { patientContacts } from '@/lib/data/patients';
import { liveEntryOfPatient, listQueue, populateQueue, type QueueDoc, type QueueStatus } from '@/lib/data/queue';
import { roomExists } from '@/lib/data/rooms';
import { visitExists } from '@/lib/data/visits';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { getSettings } from '@/lib/settings';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { createQueueEntry } from '@/lib/queue-entry';
import { estimateWaits } from '@/lib/queue-wait';
import { rememberedConsultMinutes } from '@/lib/queue-display';
import { dayRangeInTz } from '@/lib/tz';
import { readJson } from '@/lib/api/validate';

const QUEUE_STATUSES: QueueStatus[] = ['waiting', 'in-progress', 'away', 'completed', 'cancelled', 'no-show'];

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'queue', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const doctorId = searchParams.get('doctorId');
    const roomId = searchParams.get('roomId');
    const status = searchParams.get('status') || 'waiting';
    const display = searchParams.get('display') === 'true'; // For TV display
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '', 10) || (display ? 20 : 100), 1), 500);

    const tz = await getTenantTimezone(tenantId);
    const { start: todayStart } = dayRangeInTz(new Date(), tz);
    if ((doctorId && !isValidId(doctorId)) || (roomId && !isValidId(roomId))) return NextResponse.json({ success: true, data: [] });

    const rows = await listQueue(tenantId, {
      // 'all' is the day so far: everyone still active (even if queued before today) plus today's finished entries.
      ...(status === 'all'
        ? { liveOrSince: todayStart }
        : { statuses: status.split(',').filter((s): s is QueueStatus => (QUEUE_STATUSES as string[]).includes(s)) }),
      doctorId: doctorId || undefined,
      roomId: roomId || undefined,
      limit,
    });
    const queues = await populateQueue(tenantId, rows);

    const [avgByDoctor, settings] = await Promise.all([
      rememberedConsultMinutes(tenantId, todayStart, queues),
      getSettings(tenantId).catch(() => null),
    ]);
    const fallback = (settings as { appointmentSettings?: { defaultDuration?: number } } | null)?.appointmentSettings?.defaultDuration || 15;
    const lines = queues as (QueueDoc & { doctor?: { _id?: unknown } | null })[];
    const estimates = estimateWaits(lines, avgByDoctor, fallback);
    const data = lines.map((queue) => ({ ...queue, ...estimates.get(queue) }));

    return NextResponse.json({ success: true, data });
  } catch (error: any) {
    console.error('Error fetching queue:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch queue' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'queue', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const body = await readJson(request).catch(() => ({}));
    const { patientId, appointmentId, visitId, doctorId, roomId, queueType, priority, notes } = body ?? {};

    if (!isValidId(patientId)) {
      return NextResponse.json(
        { success: false, error: 'Patient ID required' },
        { status: 400 }
      );
    }
    for (const [label, value] of [['appointment', appointmentId], ['visit', visitId], ['doctor', doctorId], ['room', roomId]] as const) {
      if (value && !isValidId(value)) {
        return NextResponse.json({ success: false, error: `Invalid ${label}` }, { status: 400 });
      }
    }
    if (queueType && !['appointment', 'walk-in', 'follow-up'].includes(queueType)) {
      return NextResponse.json({ success: false, error: 'Invalid queue type' }, { status: 400 });
    }

    const [patient] = await patientContacts([patientId], { tenantId });
    if (!patient) {
      return NextResponse.json(
        { success: false, error: 'Patient not found' },
        { status: 404 }
      );
    }
    const patientName = `${patient.firstName} ${patient.lastName}`;

    if (appointmentId && !(await getAppointmentRow(tenantId, appointmentId))) {
      return NextResponse.json(
        { success: false, error: 'Appointment not found' },
        { status: 404 }
      );
    }
    // One live queue entry per patient: a second click (or a second desk) must not seat them twice.
    const alreadyInQueue = (live: { queueNumber: string | null }) =>
      NextResponse.json(
        { success: false, error: `${patientName} is already in the queue as ${live.queueNumber ?? 'an active entry'}` },
        { status: 409 }
      );
    const live = await liveEntryOfPatient(tenantId, patientId);
    if (live) return alreadyInQueue(live);
    if (doctorId && !(await doctorExists(tenantId, doctorId))) {
      return NextResponse.json({ success: false, error: 'Doctor not found' }, { status: 404 });
    }
    if (roomId && !(await roomExists(tenantId, roomId))) {
      return NextResponse.json({ success: false, error: 'Room not found' }, { status: 404 });
    }
    if (visitId && !(await visitExists(tenantId, visitId))) {
      return NextResponse.json({ success: false, error: 'Visit not found' }, { status: 404 });
    }

    const entry = await createQueueEntry({
      tenantId,
      patient: { id: patient._id, firstName: patient.firstName, lastName: patient.lastName },
      queueType: queueType || 'appointment',
      appointmentId,
      visitId,
      doctorId,
      roomId,
      priority: Number.isFinite(Number(priority)) ? Math.min(2, Math.max(0, Math.round(Number(priority)))) : 0,
      notes: typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 500) : undefined,
    });
    // Another desk seated them since the check above.
    if (!entry.seated) return alreadyInQueue(entry.live);
    const { row } = entry;

    const [queue] = await populateQueue(tenantId, [row]);

    await createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId: tenantId,
      action: 'create',
      resource: 'system',
      resourceId: row.id,
      description: `Added patient to queue: ${row.queueNumber}`,
    });

    const settings = await getSettings(tenantId);
    if (settings?.automationSettings?.autoQueueOptimization) {
      const { autoOptimizeQueueOnJoin } = await import('@/lib/automations/queue-optimization');
      after(() => autoOptimizeQueueOnJoin(row.id, tenantId).catch(console.error));
    }
    after(() =>
      import('@/lib/automations/queue-notifications')
        .then(({ notifyQueuePositions }) => notifyQueuePositions(tenantId))
        .catch((error) => console.error('[Queue API] Error sending queue position updates:', error))
    );

    return NextResponse.json({ success: true, data: queue }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating queue entry:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create queue entry' },
      { status: 500 }
    );
  }
}
