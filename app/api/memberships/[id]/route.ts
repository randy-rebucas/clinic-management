import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getPermissionChecker, refuseAccess } from '@/app/lib/auth-helpers';
import { createAuditLog } from '@/lib/audit';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { membershipPermissions } from '@/lib/membership-access';
import { MEMBERSHIP_STATUSES, MEMBERSHIP_TIERS, TIER, renewedUntil } from '@/lib/memberships';
import { getMembershipDetail, membershipWithPatient, updateMembership, type MembershipRow } from '@/lib/data/memberships';

// Points, totals, benefits, discount and transactions are deliberately not editable here:
// points go through /points, benefits/discount are derived from the tier on every save.
const membershipUpdateSchema = z.union([
  z.object({ action: z.literal('renew') }).strict(),
  z
    .object({
      tier: z.enum(MEMBERSHIP_TIERS).optional(),
      status: z.enum(MEMBERSHIP_STATUSES).optional(),
      expiryDate: z.coerce.date().nullable().optional(),
      renewalDate: z.coerce.date().nullable().optional(),
      notes: z.string().max(10000).optional(),
    })
    .strict(),
]);

const dateKey = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

/**
 * GET /api/memberships/:id — the record: member, tier, dates, the points history with who
 * recorded each entry, who referred them (with that member's record) and whom they referred.
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const can = await getPermissionChecker(ctx.session);
  if (!membershipPermissions(can).canRead) return refuseAccess(ctx.session, 'Cannot read memberships', 'memberships');

  const { id } = await params;
  if (!isValidId(id)) return notFound('Membership');

  try {
    const membership = await getMembershipDetail(ctx.tenantId, id);
    if (!membership) return notFound('Membership');

    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'view',
      resource: 'membership',
      resourceId: membership._id,
      dataSubject: membership.patient?._id,
      description: `Viewed membership ${membership.membershipNumber}`,
    });

    return NextResponse.json({ success: true, data: membership });
  } catch (error) {
    console.error('Error fetching membership:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch membership' }, { status: 500 });
  }
}

/**
 * PUT /api/memberships/:id
 * `{ action: 'renew' }` extends a membership by a year (from its end date, or from today once
 * that has passed) and makes it active: the billing desk may renew active and expired ones;
 * a suspended or inactive one needs `memberships:write`. Anything else (tier,
 * status, dates, notes) needs `memberships:write`. A membership can't be made active with an
 * end date that has passed; the nightly job would expire it again.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const can = await getPermissionChecker(ctx.session);
  const perms = membershipPermissions(can);

  const { id } = await params;
  if (!isValidId(id)) return notFound('Membership');

  const parsed = await parseBody(request, membershipUpdateSchema);
  if (isValidationError(parsed)) return parsed;
  const body = parsed.data;
  const renew = 'action' in body;

  if (renew ? !perms.canRenew : !perms.canManage) {
    return refuseAccess(
      ctx.session,
      renew ? 'Cannot renew memberships' : 'Only someone who manages memberships can change this',
      'memberships',
      renew ? 'update' : 'write'
    );
  }

  try {
    const now = new Date();
    const saved = await updateMembership(ctx.tenantId, id, (current: MembershipRow) => {
      if (renew) {
        // A suspended or inactive membership is put back only by someone who manages memberships.
        if (current.status !== 'active' && current.status !== 'expired' && !perms.canManage) {
          return { error: `A ${current.status} membership can't be renewed. Reactivate it first.`, status: 409 };
        }
        return { expiryDate: renewedUntil(current.expiryDate ?? undefined, now), renewalDate: now, status: 'active' as const };
      }
      // Only the fields sent change; a date sent as null is cleared.
      const set: Partial<Pick<MembershipRow, 'tier' | 'status' | 'expiryDate' | 'renewalDate' | 'notes'>> = {};
      if (body.tier !== undefined) set.tier = body.tier;
      if (body.status !== undefined) set.status = body.status;
      if (body.expiryDate !== undefined) set.expiryDate = body.expiryDate;
      if (body.renewalDate !== undefined) set.renewalDate = body.renewalDate;
      if (body.notes !== undefined) set.notes = body.notes;
      const status = set.status ?? current.status;
      const expiry = set.expiryDate !== undefined ? set.expiryDate : current.expiryDate;
      if (status === 'active' && expiry && expiry.getTime() < now.getTime()) {
        return { error: 'Its end date has passed. Renew it, or set a later end date, to make it active.', status: 400 };
      }
      return set;
    });
    if (!saved) return notFound('Membership');
    if ('error' in saved) return NextResponse.json({ success: false, error: saved.error }, { status: saved.status });

    const view = (m: MembershipRow) => ({ tier: m.tier, status: m.status, expiryDate: dateKey(m.expiryDate), notes: m.notes ?? '' });
    const before = view(saved.before);
    const after = view(saved.after);
    const changes = (Object.keys(before) as (keyof typeof before)[])
      .filter((k) => before[k] !== after[k])
      .map((k) => ({ field: k, oldValue: k === 'notes' ? undefined : before[k], newValue: k === 'notes' ? undefined : after[k] }));

    const m = saved.after;
    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'update',
      resource: 'membership',
      resourceId: m.id,
      dataSubject: m.patientId,
      changes,
      description: renew
        ? `Renewed membership ${m.membershipNumber} until ${m.expiryDate?.toISOString().slice(0, 10)}`
        : `Updated membership ${m.membershipNumber}${before.tier !== after.tier ? ` (${TIER[before.tier as keyof typeof TIER].label} → ${TIER[after.tier as keyof typeof TIER].label})` : ''}`,
    });

    return NextResponse.json({ success: true, data: await membershipWithPatient(ctx.tenantId, m) });
  } catch (error: any) {
    console.error('Error updating membership:', error);
    return NextResponse.json({ success: false, error: 'Failed to update membership' }, { status: 500 });
  }
}
