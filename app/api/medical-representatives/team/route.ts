import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  clearRepTeam,
  countTeamMembers,
  createTeamFor,
  deleteTeam,
  getTeam,
  removeTeamManager,
  renameTeam,
  teamInvitees,
  teamMembers,
  teamName,
  userName,
} from '@/lib/data/reps';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { teamCoverage } from '@/lib/rep-billing';
import { memberStats } from '@/lib/rep-team-stats';
import { requireRepSession, isRepSessionError } from '../_lib/rep-session';
import { loadTeamMe, isTeamManager, requireTeamManager, isTeamError, teamError } from '../_lib/rep-team';

const nameSchema = z.object({ name: z.string().trim().min(2).max(200) });

/**
 * GET /api/medical-representatives/team
 * The rep's team, if any, and any pending invite. Managers also get every member with their
 * visit counts and the team's pending invites.
 */
export async function GET() {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;
    const me = await loadTeamMe(rep);
    if (!me) return teamError(404, 'Medical representative not found');

    let invite = null;
    if (me.teamInvite?.teamId) {
      const [name, inviter] = await Promise.all([teamName(me.teamInvite.teamId), userName(me.teamInvite.invitedBy)]);
      if (name !== null) invite = { teamId: me.teamInvite.teamId, teamName: name, invitedBy: inviter ?? null, invitedAt: me.teamInvite.invitedAt };
    }

    const team = me.teamId ? await getTeam(me.teamId) : null;
    if (!team) return NextResponse.json({ success: true, data: { invite, team: null } });

    const manager = isTeamManager(team, rep.owner.userId);
    const members = await teamMembers(team._id);
    const managers = members.filter((m) => isTeamManager(team, m.userId)).map((m) => `${m.firstName} ${m.lastName}`);

    const data: Record<string, unknown> = {
      id: team._id,
      name: team.name,
      role: manager ? 'manager' : 'member',
      managers,
      memberCount: members.length,
      subscription: await teamCoverage(team._id),
    };

    if (manager) {
      const stats = await memberStats(members.map((m) => m.userId));
      data.members = members.map((m) => ({
        id: m._id,
        name: `${m.firstName} ${m.lastName}`,
        email: m.email,
        territory: m.territory ?? null,
        role: isTeamManager(team, m.userId) ? 'manager' : 'member',
        stats: stats.get(String(m.userId)) ?? { visitsThisMonth: 0, completedThisMonth: 0, upcoming: 0, pendingRequests: 0, lastVisitAt: null },
      }));
      const invited = await teamInvitees(team._id);
      data.pendingInvites = invited.map((r) => ({ id: r._id, name: `${r.firstName} ${r.lastName}`, email: r.email, invitedAt: r.invitedAt ?? undefined }));
    }

    return NextResponse.json({ success: true, data: { invite, team: data } });
  } catch (error) {
    console.error('Get rep team error:', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * POST /api/medical-representatives/team  { name }
 * Start a team for your company; you become its manager.
 */
export async function POST(request: NextRequest) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;
    const parsed = await parseBody(request, nameSchema);
    if (isValidationError(parsed)) return parsed;
    const me = await loadTeamMe(rep);
    if (!me) return teamError(404, 'Medical representative not found');
    if (me.teamId) return teamError(409, 'You are already on a team. Leave it first.', 'ALREADY_ON_TEAM');

    const team = await createTeamFor(me._id, rep.owner.userId, parsed.data.name);
    if (!team) return teamError(409, 'You are already on a team. Leave it first.', 'ALREADY_ON_TEAM');
    return NextResponse.json({ success: true, data: { id: team._id, name: team.name, role: 'manager' } }, { status: 201 });
  } catch (error) {
    console.error('Create rep team error:', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

/** PUT /api/medical-representatives/team  { name } — rename (manager). */
export async function PUT(request: NextRequest) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;
    const parsed = await parseBody(request, nameSchema);
    if (isValidationError(parsed)) return parsed;
    const ctx = await requireTeamManager(rep);
    if (isTeamError(ctx)) return ctx;
    await renameTeam(ctx.team._id, parsed.data.name);
    return NextResponse.json({ success: true, data: { id: ctx.team._id, name: parsed.data.name } });
  } catch (error) {
    console.error('Rename rep team error:', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * DELETE /api/medical-representatives/team
 * Leave your team. The last manager can only leave once everyone else has; the team then closes.
 */
export async function DELETE() {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;
    const me = await loadTeamMe(rep);
    if (!me) return teamError(404, 'Medical representative not found');
    if (!me.teamId) return teamError(404, 'You are not on a team.', 'NO_TEAM');
    const team = await getTeam(me.teamId);

    if (team && isTeamManager(team, rep.owner.userId)) {
      const otherManagers = team.managerUserIds.filter((id) => id !== rep.owner.userId);
      const others = await countTeamMembers(team._id, me._id);
      if (!otherManagers.length && others > 0) {
        return teamError(409, 'Remove the other members before you leave; you are the team’s only manager.', 'TEAM_HAS_MEMBERS');
      }
      if (!others) {
        // Clears the rep's own teamId with the team (the column references it).
        await deleteTeam(team._id);
      } else {
        await removeTeamManager(team._id, rep.owner.userId);
      }
    }
    await clearRepTeam(me._id);
    return NextResponse.json({ success: true, message: 'You left the team.' });
  } catch (error) {
    console.error('Leave rep team error:', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
