import { NextRequest, NextResponse } from 'next/server';
import { verifySession } from '@/app/lib/dal';
import { requirePermission } from '@/app/lib/auth-helpers';
import { createAuditLog } from '@/lib/audit';
import { getTenantContext } from '@/lib/tenant';
import { isValidId } from '@/lib/api/tenant-session';
import { getQueueRow, populateQueue, updateQueueEntry } from '@/lib/data/queue';
import { applyRateLimit, rateLimiters } from '@/lib/middleware/rate-limit';
import { getSettings } from '@/lib/settings';
import { readJson } from '@/lib/api/validate';

/** A finished entry has nothing left to check in to. */
const CLOSED_STATUSES = new Set(['completed', 'cancelled', 'no-show']);

/**
 * Queue check-in.
 * - Manual check-in (queueId) is a staff action and requires a session with queue access.
 * - QR check-in (kiosk) may be anonymous but only on the clinic's subdomain, at a clinic with
 *   self check-in on, and the QR's patient id must match the queue entry. Anonymous callers are
 *   rate limited and get a minimal response.
 */
export async function POST(request: NextRequest) {
  const session = await verifySession();

  try {
    const body = await readJson(request).catch(() => ({}));
    const { qrCode, queueId: directQueueId } = body ?? {};

    let queueId: unknown;
    let patientId: unknown;
    let checkInMethod: 'qr_code' | 'manual' = 'manual';

    if (qrCode) {
      checkInMethod = 'qr_code';
      let qrData;
      try {
        qrData = typeof qrCode === 'string' ? JSON.parse(qrCode) : qrCode;
      } catch {
        return NextResponse.json(
          { success: false, error: 'Invalid QR code format' },
          { status: 400 }
        );
      }
      queueId = qrData?.queueId;
      patientId = qrData?.patientId;
      if (!isValidId(patientId)) {
        return NextResponse.json({ success: false, error: 'Invalid QR code format' }, { status: 400 });
      }
    } else if (directQueueId) {
      queueId = directQueueId;
    } else {
      return NextResponse.json(
        { success: false, error: 'Queue ID or QR code required' },
        { status: 400 }
      );
    }

    if (!isValidId(queueId)) {
      return NextResponse.json(
        { success: false, error: 'Queue ID not found' },
        { status: 400 }
      );
    }

    // Resolve the clinic: the staff session's clinic, else the subdomain's (kiosk).
    const tenantContext = await getTenantContext();
    let tenantId: string | null = null;
    let isStaff = false;
    if (session?.tenantId && (!tenantContext.tenantId || tenantContext.tenantId === session.tenantId)) {
      const denied = await requirePermission(session, 'queue', 'update');
      if (!denied) {
        tenantId = session.tenantId;
        isStaff = true;
      }
    }
    if (!isStaff) {
      if (checkInMethod === 'manual') {
        return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
      }
      const limited = await applyRateLimit(request, rateLimiters.public);
      if (limited) return limited;
      tenantId = tenantContext.tenantId;
    }
    if (!tenantId) {
      return NextResponse.json({ success: false, error: 'Clinic not found' }, { status: 400 });
    }
    if (!isStaff) {
      const settings = await getSettings(tenantId);
      if (!settings?.queueSettings?.patientSelfCheckIn) {
        return NextResponse.json({ success: false, error: 'Self check-in is off at this clinic.' }, { status: 403 });
      }
    }
    let row = await getQueueRow(tenantId, queueId);

    if (!row) {
      return NextResponse.json(
        { success: false, error: 'Queue entry not found' },
        { status: 404 }
      );
    }

    if (patientId && row.patientId !== patientId) {
      return NextResponse.json(
        { success: false, error: 'QR code does not match queue entry' },
        { status: 403 }
      );
    }

    const respond = async (message: string) => {
      const current = row!;
      return NextResponse.json({
        success: true,
        data: isStaff
          ? (await populateQueue(tenantId!, [current]))[0]
          : { queueNumber: current.queueNumber, status: current.status, checkedIn: current.checkedIn, checkedInAt: current.checkedInAt ?? undefined },
        message,
      });
    };

    if (row.checkedIn) {
      return respond('Already checked in');
    }

    if (CLOSED_STATUSES.has(row.status)) {
      return NextResponse.json({ success: false, error: 'This queue entry is already closed.' }, { status: 409 });
    }

    row = await updateQueueEntry(row, { checkedIn: true, checkedInAt: new Date(), checkInMethod });

    await createAuditLog({
      userId: session?.userId || 'public',
      userEmail: session?.email || (checkInMethod === 'qr_code' ? 'qr_checkin' : 'manual_checkin'),
      userRole: session?.role || 'public',
      tenantId: tenantId,
      action: 'update',
      resource: 'system',
      resourceId: row.id,
      description: `Patient checked in via ${checkInMethod === 'qr_code' ? 'QR code' : 'manual check-in'}: ${row.queueNumber}`,
      metadata: {
        checkInMethod,
      },
    });

    return respond('Checked in successfully');
  } catch (error) {
    console.error('Error processing QR check-in:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to process check-in' },
      { status: 500 }
    );
  }
}
