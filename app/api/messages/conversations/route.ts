import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';
import { isActiveClinicUser, listMyConversations, myTotalUnread, startDirectConversation } from '@/lib/data/chat';
import { serializeConversations } from '../_lib/conversations';
import { logChatChange, memberName } from '../_lib/message-audit';
import { SUPPORT_CONTACT, SUPPORT_ID } from '@/lib/messaging';
import { upsertSupportThread } from '@/lib/support-chat';

const LIST_LIMIT = 50;

// A colleague's id, or "support" for the caller's thread with the MyClinicSoft team.
const startConversationSchema = z.object({ userId: z.union([zObjectId, z.literal(SUPPORT_ID)]) });

/** The caller's conversations, most recent first, plus their total unread message count. */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  try {
    const [rows, totalUnread] = await Promise.all([
      listMyConversations(tenantId, session.userId, LIST_LIMIT),
      myTotalUnread(tenantId, session.userId),
    ]);

    const conversations = await serializeConversations(tenantId, session.userId, rows);
    return NextResponse.json({ success: true, data: { conversations, totalUnread } });
  } catch (error: any) {
    console.error('Error fetching conversations:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch conversations' }, { status: 500 });
  }
}

/** Find or start the caller's conversation with another staff member, or with Support. */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  try {
    const parsed = await parseBody(request, startConversationSchema);
    if (isValidationError(parsed)) return parsed;
    const { userId } = parsed.data;

    if (userId === SUPPORT_ID) {
      const { conversation, created } = await upsertSupportThread(tenantId, session.userId);
      if (created) {
        await logChatChange(ctx, request, {
          action: 'create',
          resourceId: conversation.id,
          description: `Started a conversation with ${SUPPORT_CONTACT.name}`,
        });
      }
      const [summary] = await serializeConversations(tenantId, session.userId, [conversation]);
      return NextResponse.json({ success: true, data: summary });
    }

    if (userId === session.userId) {
      return NextResponse.json({ success: false, error: 'You cannot message yourself' }, { status: 400 });
    }
    if (!(await isActiveClinicUser(tenantId, userId))) {
      return NextResponse.json({ success: false, error: 'User not found' }, { status: 404 });
    }

    const { conversation, created } = await startDirectConversation(tenantId, session.userId, userId);

    // Only the first time this pair talks; reopening an existing conversation isn't news.
    if (created) {
      await logChatChange(ctx, request, {
        action: 'create',
        resourceId: conversation.id,
        description: `Started a conversation with ${await memberName(tenantId, userId)}`,
      });
    }

    const [summary] = await serializeConversations(tenantId, session.userId, [conversation]);
    return NextResponse.json({ success: true, data: summary });
  } catch (error: any) {
    console.error('Error starting conversation:', error);
    return NextResponse.json({ success: false, error: 'Failed to start conversation' }, { status: 500 });
  }
}
