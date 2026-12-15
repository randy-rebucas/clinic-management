import { NextRequest, NextResponse, after } from 'next/server';
import { clinicSupportRequests, createSupportRequest } from '@/lib/data/support';
import { clinicDisplayNames } from '@/lib/data/tenants';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { NewTicketSchema, notifyPlatformTeam } from '@/lib/support';
import { supportReference } from '@/lib/platform-console';

/** GET /api/support — the clinic's support requests, newest activity first. Admins only. */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  if (!isAdmin(ctx.session)) return refuseAccess(ctx.session, 'Only clinic administrators can contact support');

  const rows = await clinicSupportRequests(ctx.tenantId, 100);
  return NextResponse.json({
    success: true,
    data: rows.map((r) => ({
      id: r.id,
      reference: supportReference(r.id),
      subject: r.subject,
      category: r.category,
      status: r.status,
      replies: r.replies,
      lastReplyBy: r.lastReplyBy ?? 'requester',
      lastActivityAt: r.lastActivityAt ?? r.createdAt,
    })),
  });
}

/** POST /api/support — open a support request with the MyClinicSoft team. Admins only. */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  if (!isAdmin(ctx.session)) return refuseAccess(ctx.session, 'Only clinic administrators can contact support', 'administration', 'write');

  const parsed = await parseBody(request, NewTicketSchema);
  if (isValidationError(parsed)) return parsed;

  const ticket = await createSupportRequest({
    tenantId: ctx.tenantId,
    userId: ctx.session.userId,
    email: ctx.session.email,
    subject: parsed.data.subject,
    category: parsed.data.category,
    message: parsed.data.message,
    source: 'clinic',
  });

  const clinicName = (await clinicDisplayNames([ctx.tenantId])).get(ctx.tenantId);
  after(() => notifyPlatformTeam(ticket.id, parsed.data.subject, clinicName || 'a clinic', ctx.session.email, parsed.data.message, true));

  return NextResponse.json(
    { success: true, data: { id: ticket.id, reference: supportReference(ticket.id) } },
    { status: 201 }
  );
}
