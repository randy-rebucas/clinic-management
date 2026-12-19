import { NextRequest, NextResponse } from 'next/server';
import { getFamilyRecord } from '@/lib/data/patient-family';
import { clinicsPublicInfo } from '@/lib/data/tenants';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';

// GET /api/patients/[id]/tenants
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'patients', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Patient');

    const patient = await getFamilyRecord(id);
    if (!patient || !patient.tenantIds.includes(ctx.tenantId)) return notFound('Patient');

    // Public-facing clinic info only; never another clinic's settings or billing.
    const tenants = await clinicsPublicInfo(patient.tenantIds);
    return NextResponse.json({ success: true, tenants });
  } catch (error: any) {
    console.error('Error fetching patient clinics:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch clinics' }, { status: 500 });
  }
}
