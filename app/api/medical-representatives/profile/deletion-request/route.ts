import { NextRequest, NextResponse, after } from 'next/server';
import { requireRepSession, isRepSessionError, repOwner } from '../../_lib/rep-session';
import { getOwnRepRow } from '@/lib/data/reps';
import { createSupportRequest, openDeletionRequestOf } from '@/lib/data/support';
import { notifyPlatformTeam } from '@/lib/support';
import { supportReference } from '@/lib/platform-console';
import { applyRateLimit, rateLimiters } from '@/lib/middleware/rate-limit';
import { readJson } from '@/lib/api/validate';

type Status = 'open' | 'in-progress' | 'resolved' | 'closed';
type View = { reference: string; status: Status; requestedAt: string };

function toView(r: { _id: unknown; status: Status; createdAt: Date }): View {
  return { reference: supportReference(String(r._id)), status: r.status, requestedAt: new Date(r.createdAt).toISOString() };
}

async function openRequest(userId: string): Promise<View | null> {
  const r = await openDeletionRequestOf({ userId });
  return r ? toView({ _id: r.id, status: r.status, createdAt: r.createdAt }) : null;
}

/**
 * GET /api/medical-representatives/profile/deletion-request → { data: View | null }: the rep's
 * unfinished account-deletion request, if any.
 */
export async function GET() {
  const rep = await requireRepSession();
  if (isRepSessionError(rep)) return rep;
  try {
    return NextResponse.json({ success: true, data: await openRequest(rep.session.userId) });
  } catch (error) {
    console.error('Rep deletion request lookup failed:', error);
    return NextResponse.json({ success: false, error: 'Couldn’t check your request. Please try again.' }, { status: 500 });
  }
}

/**
 * POST /api/medical-representatives/profile/deletion-request { reason? }: ask, in eMedRoute, for
 * the account to be deleted (App Store 5.1.1(v): deletion starts in the app). The platform team
 * verifies and completes it, as for the web /delete-account page; nothing is deleted here. Asking
 * again while one is open returns that one.
 */
export async function POST(request: NextRequest) {
  const rep = await requireRepSession();
  if (isRepSessionError(rep)) return rep;

  let reason: string | undefined;
  try {
    const body = (await readJson(request).catch(() => ({}))) as { reason?: unknown };
    if (typeof body.reason === 'string' && body.reason.trim()) reason = body.reason.trim().slice(0, 1000);
  } catch {
    reason = undefined;
  }

  const limited = await applyRateLimit(request, rateLimiters.publicWrite, `rep-deletion:${rep.session.userId}`);
  if (limited) return limited;

  try {
    const existing = await openRequest(rep.session.userId);
    if (existing) return NextResponse.json({ success: true, data: existing });

    const row = await getOwnRepRow(rep.owner);
    const profile = row ? { _id: row.id, firstName: row.firstName, lastName: row.lastName, email: row.email, phone: row.phone, company: row.company } : null;
    const email = profile?.email || rep.session.email;
    if (!email) return NextResponse.json({ success: false, error: 'Account not found' }, { status: 404 });

    const name = [profile?.firstName, profile?.lastName].filter(Boolean).join(' ') || email;
    const subject = 'eMedRoute account deletion request';
    const message = [
      'The rep asked, in the eMedRoute app, for their account to be deleted.',
      reason ? `Reason: ${reason}` : null,
      '',
      `— Rep: ${name}${profile?.company ? ` (${profile.company})` : ''}`,
      profile?._id ? `Profile: ${String(profile._id)}` : null,
      `Email: ${email}`,
      profile?.phone ? `Mobile: ${profile.phone}` : null,
    ]
      .filter((l) => l !== null)
      .join('\n');

    const created = await createSupportRequest({
      ...repOwner(rep),
      email,
      kind: 'account-deletion',
      subject,
      category: 'account',
      message,
      source: 'medical-rep',
    });
    const id = created.id;
    after(() => notifyPlatformTeam(id, subject, 'the eMedRoute app', email, message, true));

    const { createAuditLog } = await import('@/lib/audit');
    after(() =>
      createAuditLog({
        userId: rep.session.userId,
        action: 'create',
        resource: 'user',
        resourceId: rep.session.userId,
        description: `Rep requested eMedRoute account deletion in the app (${supportReference(id)})`,
        isSensitive: true,
      })
    );

    return NextResponse.json(
      { success: true, data: toView({ _id: id, status: 'open', createdAt: created.createdAt }) },
      { status: 201 }
    );
  } catch (error) {
    console.error('Rep deletion request failed:', error);
    return NextResponse.json({ success: false, error: 'Couldn’t send your request. Please try again.' }, { status: 500 });
  }
}
