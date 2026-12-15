import { NextRequest, NextResponse } from 'next/server';
import { patientMembershipCards } from '@/lib/data/patient-app-account';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { TIER, benefitLabel, billingDiscount, membershipState } from '@/lib/memberships';
import { scopedTenantIds } from '../_lib/patient-scope';
import { linkedRecords } from '../_lib/linked-records';
import { activeSessionPatient } from '../_lib/owned-record';

/** Points history shown per card, newest first. */
const HISTORY_LIMIT = 10;

/**
 * The change to the balance: stored earn/redeem/expire amounts are positive (the type says which
 * way they went), adjustments carry their own sign.
 */
function signedPoints(t: { type: string; points: number }): number {
  const n = Number(t.points) || 0;
  if (t.type === 'redeem' || t.type === 'expire') return -Math.abs(n);
  if (t.type === 'earn') return Math.abs(n);
  return n;
}

/**
 * GET /api/patients/me/membership
 * The patient's loyalty memberships, one per clinic (their own record's clinics plus linked
 * ones, narrowed to the session's clinic when it carries one). Read-only. Staff notes, referral
 * links, who recorded each transaction and reminder bookkeeping are never returned.
 * → 200 [{ id, tenantId, clinicName, membershipNumber, tier, tierLabel, status, state, points,
 *          totalPointsEarned, totalPointsRedeemed, discountPercentage, discountActive, benefits,
 *          joinDate, expiryDate, history: [{ type, points (signed: + earned, − used/expired), description, createdAt }] }]
 * An empty array when the patient has no membership.
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request);
  if (!session) return patientAuthError(request);

  try {
    const patient = await activeSessionPatient(request, session);
    if (patient instanceof NextResponse) return patient;

    const linked = await linkedRecords(patient);
    // Memberships are per clinic, so only clinics the patient is registered at count.
    const scope = scopedTenantIds(linked.tenantIds, session) ?? [];
    if (!scope.length) return NextResponse.json({ success: true, data: [] });

    // A clinic that has closed its account no longer shows (left out by the read).
    const memberships = await patientMembershipCards(linked.patientIds, scope, HISTORY_LIMIT);
    const now = Date.now();

    const data = memberships
      .map((m) => {
        const discount = billingDiscount(m, now);
        return {
          id: String(m._id),
          tenantId: String(m.tenantId),
          clinicName: m.clinicName || null,
          membershipNumber: m.membershipNumber,
          tier: m.tier,
          tierLabel: TIER[m.tier]?.label ?? m.tier,
          status: m.status,
          state: membershipState(m, now),
          points: m.points ?? 0,
          totalPointsEarned: m.totalPointsEarned ?? 0,
          totalPointsRedeemed: m.totalPointsRedeemed ?? 0,
          discountPercentage: m.discountPercentage ?? 0,
          discountActive: discount !== null,
          benefits: (m.benefits ?? []).map(benefitLabel),
          joinDate: m.joinDate ?? null,
          expiryDate: m.expiryDate ?? null,
          history: (m.transactions ?? [])
            .map((t) => ({ type: t.type, points: signedPoints(t), description: t.description, createdAt: t.createdAt ?? null }))
            .reverse(),
        };
      })
      // Best tier first, then by clinic name.
      .sort((a, b) => (TIER[b.tier]?.rank ?? 0) - (TIER[a.tier]?.rank ?? 0) || String(a.clinicName).localeCompare(String(b.clinicName)));

    return NextResponse.json({ success: true, data });
  } catch (error) {
    logger.error('Error fetching patient membership', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch membership' }, { status: 500 });
  }
}
