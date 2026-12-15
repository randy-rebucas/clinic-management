import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { myDoctorProfileId } from '@/lib/doctor-access';
import { referralInsights } from '@/lib/data/referrals';
import { WAIT_BUCKETS } from '@/lib/referrals';
/**
 * GET /api/referrals/insights[?mine=true]
 * What needs following up: referrals still waiting for a reply by how long they've waited (and how
 * many are urgent, and how many wait on the signed-in doctor), where every referral stands, where
 * the clinic sends patients most, and how referrals split by direction. `mine` = referrals the
 * signed-in doctor sent or receives.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'referrals', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const me = await myDoctorProfileId(tenantId, session.userId);
    const mine = request.nextUrl.searchParams.get('mine') === 'true';
    if (mine && !me) return NextResponse.json({ success: false, error: 'Your login is not linked to a doctor profile' }, { status: 400 });
    const x = await referralInsights(tenantId, { mine: mine ? me! : undefined, me, now: new Date() });
    const oldest = Math.max(-1, ...[...x.waiting.values()].map((r) => r.oldest));

    return NextResponse.json({
      success: true,
      data: {
        status: x.status,
        waiting: WAIT_BUCKETS.map((b) => ({ key: b.key, label: b.label, short: b.short, count: x.waiting.get(b.key)?.n || 0 })),
        oldestWaitingDays: oldest >= 0 ? oldest : null,
        urgentWaiting: x.urgentWaiting,
        toMe: x.toMe,
        destinations: x.destinations.map((r) => ({
          key: r.key,
          name: r.doctorId ? (r.doctorName?.trim() ?? 'A doctor no longer on file') : r.clinic || 'Unnamed clinic',
          note: r.doctorId ? (r.doctorName ? (r.specialty ?? 'Doctor here') : 'Doctor here') : 'Outside',
          count: r.n,
        })),
        directions: x.directions,
      },
    });
  } catch (error) {
    console.error('Error building referral insights:', error);
    return NextResponse.json({ success: false, error: 'Failed to load referral insights' }, { status: 500 });
  }
}
