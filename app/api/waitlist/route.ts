import { NextRequest, NextResponse } from 'next/server';
import { patientAtClinic } from '@/lib/data/appointments';
import { doctorExists } from '@/lib/data/doctors';
import { addToWaitlist, removeFromWaitlist } from '@/lib/automations/waitlist-management';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { readJson } from '@/lib/api/validate';

/**
 * Add patient to waitlist
 */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'appointments', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const body = await readJson(request).catch(() => ({}));

    if (!isValidId(body?.patientId)) {
      return NextResponse.json(
        { success: false, error: 'Patient ID is required' },
        { status: 400 }
      );
    }
    if (!(await patientAtClinic(tenantId, body.patientId))) {
      return NextResponse.json({ success: false, error: 'Patient not found' }, { status: 404 });
    }
    if (body.doctorId && (!isValidId(body.doctorId) || !(await doctorExists(tenantId, String(body.doctorId).toLowerCase())))) {
      return NextResponse.json({ success: false, error: 'Doctor not found' }, { status: 404 });
    }
    const preferredDate = body.preferredDate ? new Date(body.preferredDate) : undefined;
    if (preferredDate && isNaN(preferredDate.getTime())) {
      return NextResponse.json({ success: false, error: 'Invalid preferred date' }, { status: 400 });
    }

    const result = await addToWaitlist(body.patientId, {
      tenantId,
      doctorId: body.doctorId || undefined,
      preferredDate,
      preferredTime: typeof body.preferredTime === 'string' ? body.preferredTime.slice(0, 10) : undefined,
      priority: typeof body.priority === 'number' || typeof body.priority === 'string' ? body.priority : undefined,
    });

    if (!result.success) {
      return NextResponse.json(
        { success: false, error: 'Failed to add to waitlist' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Patient added to waitlist',
      data: result,
    });
  } catch (error: any) {
    console.error('Error adding to waitlist:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to add to waitlist' },
      { status: 500 }
    );
  }
}

/**
 * Remove patient from waitlist
 */
export async function DELETE(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'appointments', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const patientId = request.nextUrl.searchParams.get('patientId');

    if (!isValidId(patientId)) {
      return NextResponse.json(
        { success: false, error: 'Patient ID is required' },
        { status: 400 }
      );
    }

    const result = await removeFromWaitlist(patientId, tenantId);

    if (!result.success) {
      return NextResponse.json(
        { success: false, error: 'Failed to remove from waitlist' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Patient removed from waitlist',
      data: result,
    });
  } catch (error: any) {
    console.error('Error removing from waitlist:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to remove from waitlist' },
      { status: 500 }
    );
  }
}
