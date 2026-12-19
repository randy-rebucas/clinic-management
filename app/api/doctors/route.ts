import { NextRequest, NextResponse } from 'next/server';
import { createDoctor, listDoctors } from '@/lib/data/doctors';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createDoctorSchema, dbErrorResponse, resolveSpecialization } from './_lib/doctor-input';
import { doctorChanges, doctorLabel, logDoctorChange } from './_lib/doctor-audit';

export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'doctors', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    // List fields only: internal notes are staff-only (and this list is open to medical
    // representatives), and the stored performance snapshot is stale; figures come from the
    // productivity reports instead.
    const doctors = await listDoctors(tenantId);

    return NextResponse.json({ success: true, data: doctors });
  } catch (error: any) {
    console.error('Error fetching doctors:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch doctors' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'doctors', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const parsed = await parseBody(request, createDoctorSchema);
    if (isValidationError(parsed)) return parsed;

    const { checkSubscriptionLimit } = await import('@/lib/subscription-limits');
    const limitCheck = await checkSubscriptionLimit(tenantId, 'createDoctor');
    if (!limitCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: limitCheck.reason || 'Subscription limit exceeded',
          limit: limitCheck.limit,
          current: limitCheck.current,
          remaining: limitCheck.remaining,
        },
        { status: 403 }
      );
    }

    const resolved = await resolveSpecialization(parsed.data);
    if ('error' in resolved) {
      return NextResponse.json({ success: false, error: resolved.error }, { status: 400 });
    }
    if (!resolved.specializationId) {
      return NextResponse.json(
        { success: false, error: 'Specialization is required' },
        { status: 400 }
      );
    }

    const { doctor } = await createDoctor(tenantId, { ...resolved, specializationId: resolved.specializationId });
    await logDoctorChange(ctx, request, {
      action: 'create',
      doctorId: doctor._id,
      description: `Added ${doctorLabel(doctor)}`,
      changes: await doctorChanges({}, { ...doctor, specializationId: resolved.specializationId }),
    });
    return NextResponse.json({ success: true, data: doctor }, { status: 201 });
  } catch (error: any) {
    const known = dbErrorResponse(error);
    if (known) return known;
    console.error('Error creating doctor:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create doctor' },
      { status: 500 }
    );
  }
}
