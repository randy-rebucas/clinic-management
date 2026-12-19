import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { clinicPatientExists, clinicPatientIdsAmong } from '@/lib/data/patients';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';
import { verifyInsurance, batchVerifyInsurance } from '@/lib/automations/insurance-verification';

const verifySchema = z.object({
  patientId: zObjectId.optional(),
  patientIds: z.array(zObjectId).min(1).max(100).optional(),
});

/**
 * Verify insurance for a patient
 * POST /api/insurance/verify
 */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  // Verification writes the result back to the patient record.
  const permissionCheck = await requirePermission(ctx.session, 'patients', 'write');
  if (permissionCheck) return permissionCheck;

  const parsed = await parseBody(request, verifySchema);
  if (isValidationError(parsed)) return parsed;
  const { patientId, patientIds } = parsed.data;

  if (!patientIds && !patientId) {
    return NextResponse.json(
      { success: false, error: 'patientId or patientIds required' },
      { status: 400 }
    );
  }

  try {
    if (patientIds) {
      const uniqueIds = [...new Set(patientIds.map((id) => id.toLowerCase()))];
      const ownedIds = await clinicPatientIdsAmong(ctx.tenantId, uniqueIds);
      if (ownedIds.size !== uniqueIds.length) {
        return NextResponse.json(
          { success: false, error: 'One or more patients not found' },
          { status: 404 }
        );
      }

      const result = await batchVerifyInsurance(uniqueIds, ctx.tenantId);
      return NextResponse.json({
        success: result.success,
        data: result,
      });
    }

    if (!(await clinicPatientExists(ctx.tenantId, patientId!))) {
      return NextResponse.json(
        { success: false, error: 'Patient not found' },
        { status: 404 }
      );
    }

    const result = await verifyInsurance(patientId!, ctx.tenantId);
    return NextResponse.json({
      success: result.verified,
      data: result,
    });
  } catch (error) {
    console.error('Error verifying insurance:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to verify insurance' },
      { status: 500 }
    );
  }
}
