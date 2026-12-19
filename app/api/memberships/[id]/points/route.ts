import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { recordPoints } from '@/lib/data/memberships';
import { getPermissionChecker, refuseAccess } from '@/app/lib/auth-helpers';
import { createAuditLog } from '@/lib/audit';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';
import { membershipPermissions } from '@/lib/membership-access';

const MAX_POINTS = 1_000_000;

const pointsSchema = z
  .object({
    points: z.number().int().refine((n) => n !== 0 && Math.abs(n) <= MAX_POINTS, 'Invalid points value'),
    description: z.string().trim().min(1).max(500),
    type: z.enum(['earn', 'redeem', 'adjustment']).optional(),
    relatedEntity: z
      .object({
        type: z.enum(['visit', 'appointment', 'invoice']),
        id: zObjectId,
      })
      .optional(),
  })
  .refine((b) => b.type === 'adjustment' || b.type === undefined || b.points > 0, {
    message: 'Points must be positive for earn/redeem',
    path: ['points'],
  });

/**
 * POST /api/memberships/:id/points
 * Earn and redeem are billing-desk actions and need a membership that is active and in date.
 * A correction (`adjustment`, either sign) needs `memberships:write` and works in any state.
 * Every entry records who made it, and is audit-logged.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const { id } = await params;
  if (!isValidId(id)) return notFound('Membership');

  const parsed = await parseBody(request, pointsSchema);
  if (isValidationError(parsed)) return parsed;
  const { points, description, relatedEntity } = parsed.data;
  const transactionType = parsed.data.type || (points > 0 ? 'earn' : 'redeem');

  const perms = membershipPermissions(await getPermissionChecker(ctx.session));
  if (transactionType === 'adjustment' ? !perms.canManage : !perms.canPoints) {
    return refuseAccess(
      ctx.session,
      transactionType === 'adjustment' ? 'Only someone who manages memberships can correct points' : 'Cannot record points',
      'memberships',
      transactionType === 'adjustment' ? 'write' : 'update'
    );
  }

  try {
    const amount = Math.abs(points);
    // The balance moves by this; a correction carries its own sign.
    const balanceChange = transactionType === 'earn' ? amount : transactionType === 'redeem' ? -amount : points;

    const saved = await recordPoints(ctx.tenantId, id, {
      type: transactionType,
      entryPoints: transactionType === 'adjustment' ? points : amount,
      balanceChange,
      earned: transactionType === 'earn' ? amount : 0,
      redeemed: transactionType === 'redeem' ? amount : 0,
      description,
      relatedEntity: relatedEntity || undefined,
      performedById: ctx.session.userId,
      inDateOnly: transactionType !== 'adjustment',
    });
    if (saved === 'not-found') return notFound('Membership');
    if ('refused' in saved) {
      const current = saved.current;
      if (saved.refused === 'not-in-date') {
        const why = current.status === 'active' ? 'expired' : current.status;
        return NextResponse.json({ success: false, error: `The membership is ${why}, so points can't be earned or used. Renew or reactivate it first.` }, { status: 409 });
      }
      return NextResponse.json(
        { success: false, error: `Not enough points: ${current.points.toLocaleString('en-US')} available` },
        { status: 400 }
      );
    }
    const membership = { _id: saved.id, patient: saved.patientId, membershipNumber: saved.membershipNumber, points: saved.points, totalPointsEarned: saved.totalPointsEarned, totalPointsRedeemed: saved.totalPointsRedeemed };

    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'update',
      resource: 'membership',
      resourceId: membership._id,
      dataSubject: membership.patient,
      changes: [{ field: 'points', oldValue: membership.points - balanceChange, newValue: membership.points }],
      description: `${transactionType === 'earn' ? 'Added' : transactionType === 'redeem' ? 'Used' : 'Corrected'} ${amount} points on ${membership.membershipNumber}: ${description}`,
    });

    return NextResponse.json({ success: true, data: { _id: membership._id, points: membership.points, totalPointsEarned: membership.totalPointsEarned, totalPointsRedeemed: membership.totalPointsRedeemed } });
  } catch (error) {
    console.error('Error updating points:', error);
    return NextResponse.json({ success: false, error: 'Failed to update points' }, { status: 500 });
  }
}
