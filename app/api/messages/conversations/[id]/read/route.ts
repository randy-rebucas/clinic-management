import { NextRequest, NextResponse } from 'next/server';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { markConversationRead, markConversationUnread } from '@/lib/data/chat';

/** Mark the conversation read for the caller. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Conversation');

    if (!(await markConversationRead(tenantId, session.userId, id))) return notFound('Conversation');

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Error marking conversation read:', error);
    return NextResponse.json({ success: false, error: 'Failed to mark conversation read' }, { status: 500 });
  }
}

/** Mark the conversation unread for the caller, as a reminder to come back to it. */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Conversation');

    if (!(await markConversationUnread(tenantId, session.userId, id))) return notFound('Conversation');

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Error marking conversation unread:', error);
    return NextResponse.json({ success: false, error: 'Failed to mark conversation unread' }, { status: 500 });
  }
}
