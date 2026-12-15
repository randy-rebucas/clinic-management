import { NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { myDoctorProfileId } from '@/lib/doctor-access';
import { referralFormDoctors, referralSuggestions } from '@/lib/data/referrals';

/**
 * GET /api/referrals/form-context
 * What the referral form offers: this clinic's doctors (with specialty and whether they're away),
 * the signed-in user's own doctor profile (the default sender), and the outside clinics and
 * specialties used on earlier referrals, as suggestions.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'referrals', 'write');
  if (permissionCheck) return permissionCheck;

  try {
    const [doctors, me, { clinics, specialties }] = await Promise.all([
      referralFormDoctors(tenantId),
      myDoctorProfileId(tenantId, session.userId),
      referralSuggestions(tenantId),
    ]);

    const doctorSpecialties = doctors.map((d) => d.specialty).filter(Boolean) as string[];
    const specialtyNames = [...new Map([...specialties, ...doctorSpecialties].map((n) => [n.toLowerCase(), n])).values()];

    return NextResponse.json({
      success: true,
      data: {
        doctors: doctors.map((d) => ({
          _id: String(d._id),
          name: `Dr. ${d.firstName} ${d.lastName}`.trim(),
          specialty: d.specialty ?? null,
          onLeave: d.status === 'on-leave',
        })),
        myDoctorId: me,
        clinics,
        specialties: specialtyNames,
      },
    });
  } catch (error) {
    console.error('Error loading referral form context:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the referral form' }, { status: 500 });
  }
}
