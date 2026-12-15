import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { resolveTenantScope } from '../_lib/patient-scope';
import { linkedRecords } from '../_lib/linked-records';
import { activeSessionPatient } from '../_lib/owned-record';
import { toPatientQueueEntry } from '../_lib/queue-fields';
import { requireActiveEmcr } from '@/lib/emcr/activation';
import { countWaitingAhead } from '@/lib/data/queue';
import { livePatientQueueRow, patientQueueDoc } from '@/lib/data/patient-app-schedule';

/**
 * GET /api/patients/me/queue
 * Returns the authenticated patient's current queue entry (if any) plus their live position in
 * their doctor's line (lib/queue-position.ts, as on the staff queue screen). `checkedIn` says
 * whether they still need to check in (POST /api/patients/me/check-in).
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);

  if (!session) return patientAuthError(request);
  const locked = await requireActiveEmcr(session, 'queue');
  if (locked) return locked;

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    // This person's records at every clinic (one per clinic when linked by phone).
    const linked = await linkedRecords(patient);
    const tenant = resolveTenantScope(linked.tenantIds, session, request.nextUrl.searchParams.get('tenantId'));
    if (!tenant.ok) return tenant.response;

    const row = await livePatientQueueRow({ patientIds: linked.patientIds, tenantIds: tenant.scope });
    if (!row) {
      return NextResponse.json({ success: true, data: null });
    }
    const queueEntry = await patientQueueDoc(row);

    // 1 = next in line, counted in the entry's own doctor's line.
    const position =
      row.status === 'waiting' && row.tenantId
        ? (await countWaitingAhead(row.tenantId, { doctor: row.doctorId, priority: row.priority, queuedAt: row.queuedAt })) + 1
        : null;

    return NextResponse.json({
      success: true,
      data: toPatientQueueEntry(queueEntry, position),
    });
  } catch (error) {
    logger.error('Error fetching patient queue status', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch queue status' }, { status: 500 });
  }
}
