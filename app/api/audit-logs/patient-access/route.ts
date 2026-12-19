import { NextRequest, NextResponse } from 'next/server';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { clinicPatientExists } from '@/lib/data/patients';
import { patientAccessLog } from '@/lib/data/audit';

/**
 * Get audit logs for a specific patient (PH DPA compliance - right to access)
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Access history reveals who viewed a patient's record; restrict to clinic admins and doctors.
  if (!isAdmin(session) && session.role !== 'doctor') {
    return refuseAccess(session, 'Only administrators and doctors can see who opened a patient’s records', 'audit-log');
  }

  try {
    const patientId = request.nextUrl.searchParams.get('patientId');

    if (!patientId) {
      return NextResponse.json(
        { success: false, error: 'Patient ID required' },
        { status: 400 }
      );
    }
    if (!isValidId(patientId)) {
      return notFound('Patient');
    }

    if (!(await clinicPatientExists(tenantId, patientId.toLowerCase()))) {
      return notFound('Patient');
    }

    // Every entry that names the patient: several writers set dataSubject without isSensitive
    // (documents, referrals, memberships), and those were left out of the patient's history.
    // userId is the account (name, email) as Mongoose populate gave it, null when it is gone.
    const logs = (await patientAccessLog(tenantId, patientId.toLowerCase())).map(({ entry, user }) => {
      const { id, ...rest } = entry;
      return { _id: id, ...rest, userId: user?.id ? { _id: user.id, name: user.name, email: user.email } : null };
    });

    return NextResponse.json({
      success: true,
      data: logs,
      message: 'Patient data access history (PH DPA compliance)',
    });
  } catch (error: any) {
    console.error('Error fetching patient access logs:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch patient access logs' },
      { status: 500 }
    );
  }
}
