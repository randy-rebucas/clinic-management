import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { sendStaffMessage, visibleMessagesChangedSince, visibleMessagesPage } from '@/lib/data/chat';
import { getUserSummary } from '@/lib/data/users';
import { clinicDisplayNames } from '@/lib/data/tenants';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { sendPushToUser } from '@/lib/push-notifications';
import { MESSAGE_MAX_LENGTH } from '@/lib/messaging';
import { findMemberConversation, toChatMessage } from '../../../_lib/conversations';
import { noteStaffMessageToSupport } from '@/lib/support-chat';

const PAGE_LIMIT = 30;

const sendMessageSchema = z.object({
  body: z.string().trim().min(1, 'Message is empty').max(MESSAGE_MAX_LENGTH),
});

function parseDate(value: string | null) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Messages in a conversation, oldest first.
 * - `after` (ISO date): messages sent, edited or deleted at or after that time (by `updatedAt`),
 *   for polling. Callers replace by id.
 * - `before` (ISO date): the page of older messages sent before that time.
 * - neither: the latest page.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Conversation');
    const conversation = await findMemberConversation(tenantId, session.userId, id);
    if (!conversation) return notFound('Conversation');

    const sp = request.nextUrl.searchParams;
    const after = parseDate(sp.get('after'));
    const before = parseDate(sp.get('before'));

    if (after) {
      const rows = await visibleMessagesChangedSince(conversation, session.userId, after, 200);
      return NextResponse.json({ success: true, data: { messages: rows.map(toChatMessage), hasMore: false } });
    }

    const rows = await visibleMessagesPage(conversation, session.userId, before, PAGE_LIMIT + 1);
    const hasMore = rows.length > PAGE_LIMIT;
    const messages = rows.slice(0, PAGE_LIMIT).reverse().map(toChatMessage);
    return NextResponse.json({ success: true, data: { messages, hasMore } });
  } catch (error: any) {
    console.error('Error fetching messages:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch messages' }, { status: 500 });
  }
}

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

    const conversation = await findMemberConversation(tenantId, session.userId, id);
    if (!conversation) return notFound('Conversation');

    const parsed = await parseBody(request, sendMessageSchema);
    if (isValidationError(parsed)) return parsed;

    // The message, the preview and both members' unread counts in one transaction; a
    // conversation either member had deleted comes back for both.
    const message = await sendStaffMessage(conversation, session.userId, parsed.data.body);

    // A support thread has no other member: the platform team is counted and alerted instead.
    if (conversation.kind === 'support') {
      const [sender, clinics] = await Promise.all([getUserSummary(session.userId), clinicDisplayNames([tenantId])]);
      await noteStaffMessageToSupport(
        conversation.id,
        { name: sender?.name, email: sender?.email },
        clinics.get(tenantId) || 'a clinic',
        session.userId
      );
    }

    // Best-effort push to the recipient; never fail the send over it.
    const recipient = conversation.members.find((m) => m.userId !== session.userId);
    if (recipient) {
      getUserSummary(session.userId)
        .then((sender) =>
          sendPushToUser(
            recipient.userId,
            {
              title: sender?.name || 'New message',
              body: message.body.length > 120 ? `${message.body.slice(0, 117)}...` : message.body,
              url: `/messages?c=${id}`,
              tag: `message-${id}`,
            },
            tenantId
          )
        )
        .catch((err) => console.error('Error sending message push:', err));
    }

    return NextResponse.json({ success: true, data: toChatMessage(message) }, { status: 201 });
  } catch (error: any) {
    console.error('Error sending message:', error);
    return NextResponse.json({ success: false, error: 'Failed to send message' }, { status: 500 });
  }
}
