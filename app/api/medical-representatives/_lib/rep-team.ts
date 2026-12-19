import 'server-only';
import { NextResponse } from 'next/server';
import { getTeam, loadTeamMe as loadTeamMeOf, type TeamDoc, type TeamMe } from '@/lib/data/reps';
import type { RepSession } from './rep-session';

export type { TeamMe };

export function teamError(status: number, error: string, code?: string) {
  return NextResponse.json({ success: false, error, ...(code ? { code } : {}) }, { status });
}

export async function loadTeamMe(rep: RepSession): Promise<TeamMe | null> {
  return loadTeamMeOf(rep.owner);
}

export const isTeamManager = (team: { managerUserIds?: unknown[] } | null, userId: unknown) =>
  !!userId && !!team?.managerUserIds?.some((id) => String(id) === String(userId));

/** The caller's profile and team, refusing unless they manage it. */
export async function requireTeamManager(rep: RepSession): Promise<{ me: TeamMe; team: TeamDoc } | NextResponse> {
  const me = await loadTeamMe(rep);
  if (!me) return teamError(404, 'Medical representative not found');
  if (!me.teamId) return teamError(404, 'You are not on a team.', 'NO_TEAM');
  const team = await getTeam(me.teamId);
  if (!team) return teamError(404, 'You are not on a team.', 'NO_TEAM');
  if (!isTeamManager(team, rep.owner.userId)) return teamError(403, 'Only the team manager can do this.', 'NOT_TEAM_MANAGER');
  return { me, team };
}

export function isTeamError(v: unknown): v is NextResponse {
  return v instanceof NextResponse;
}
