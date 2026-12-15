import 'server-only';
import { NextResponse } from 'next/server';
import { verifySession, type SessionPayload } from '@/app/lib/dal';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { isHexId } from '@/lib/db/ids';
import type { NotificationOwner } from '@/lib/data/notifications';

export type NotificationScope = {
  session: SessionPayload;
  /** The caller's own notifications, in the caller's clinic (expired ones are always left out). */
  owner: NotificationOwner;
};

/**
 * Resolve the caller and whose notifications they see. Clinic users are scoped to their
 * tenant; medical representatives have no tenant, so they only see their own tenant-less
 * notifications.
 */
export async function requireNotificationScope(): Promise<NotificationScope | NextResponse> {
  const session = await verifySession();
  if (session?.role === 'medical-representative' && !session.tenantId) {
    if (!isHexId(session.userId)) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }
    return { session, owner: { userId: session.userId, tenantId: null } };
  }

  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  if (!isHexId(ctx.session.userId)) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  return { session: ctx.session, owner: { userId: ctx.session.userId, tenantId: ctx.tenantId } };
}

export function isNotificationScopeError(value: NotificationScope | NextResponse): value is NextResponse {
  return value instanceof NextResponse;
}
