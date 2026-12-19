import { NextRequest, NextResponse } from 'next/server';
import { clearTeamInvite } from '@/lib/data/reps';
import { isValidId, notFound } from '@/lib/api/tenant-session';
import { requireRepSession, isRepSessionError } from '../../../_lib/rep-session';
import { requireTeamManager, isTeamError } from '../../../_lib/rep-team';

/**
 * DELETE /api/medical-representatives/team/invites/[id]
 * Withdraw a pending invite (manager). `id` is the invited rep's.
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;
    const { id } = await params;
    if (!isValidId(id)) return notFound('Invite');
    const ctx = await requireTeamManager(rep);
    if (isTeamError(ctx)) return ctx;
    if (!(await clearTeamInvite(id, ctx.team._id))) return notFound('Invite');
    return NextResponse.json({ success: true, message: 'Invite withdrawn' });
  } catch (error) {
    console.error('Withdraw rep team invite error:', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
