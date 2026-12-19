import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { patientAtClinic } from '@/lib/data/appointments';
import { currentMedications } from '@/lib/data/prescriptions';
import { checkDrugInteractions, checkInteractionsWithPatientMedications } from '@/lib/drug-interactions';
import { readJson } from '@/lib/api/validate';

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { tenantId } = ctx;

  const permissionCheck = await requirePermission(ctx.session, 'prescriptions', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const body = await readJson(request).catch(() => null);
    const { medications, patientId, includePatientMedications } = body ?? {};

    if (!medications || !Array.isArray(medications) || medications.length > 100) {
      return NextResponse.json(
        { success: false, error: 'Medications array is required' },
        { status: 400 }
      );
    }

    let interactions;
    if (includePatientMedications && patientId) {
      const patient = typeof patientId === 'string' && isValidId(patientId) && (await patientAtClinic(tenantId, patientId));
      if (!patient) {
        return NextResponse.json(
          { success: false, error: 'Patient not found' },
          { status: 404 }
        );
      }

      interactions = checkInteractionsWithPatientMedications(medications, await currentMedications(tenantId, patientId));
    } else {
      interactions = checkDrugInteractions(medications);
    }

    return NextResponse.json({
      success: true,
      data: {
        interactions,
        hasInteractions: interactions.length > 0,
        severityCounts: {
          contraindicated: interactions.filter((i) => i.severity === 'contraindicated').length,
          severe: interactions.filter((i) => i.severity === 'severe').length,
          moderate: interactions.filter((i) => i.severity === 'moderate').length,
          mild: interactions.filter((i) => i.severity === 'mild').length,
        },
      },
    });
  } catch (error: any) {
    console.error('Error checking drug interactions:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to check drug interactions' },
      { status: 500 }
    );
  }
}
