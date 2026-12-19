import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { DELETED_MESSAGE_PREVIEW, MESSAGE_MAX_LENGTH, SUPPORT_CONTACT, canEditMessage } from '@/lib/messaging';
import { noteStaffMessageWithdrawn } from '@/lib/support-chat';
import { deleteMessageForEveryone, editMessageBody, getVisibleMessage, hideMessageFor, type ChatConversation } from '@/lib/data/chat';
import { findMemberConversation, toChatMessage } from '../../../../_lib/conversations';
import { logChatChange, memberName } from '../../../../_lib/message-audit';

type Params = { params: Promise<{ id: string; messageId: string }> };

const editMessageSchema = z.object({
  body: z.string().trim().min(1, 'Message is empty').max(MESSAGE_MAX_LENGTH),
});

/** The conversation and one message in it the caller can see, or a 404 response. */
async function loadMessage(params: Params['params']) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const { id, messageId } = await params;
  if (!isValidId(id)) return notFound('Conversation');
  const conversation = await findMemberConversation(tenantId, session.userId, id);
  if (!conversation) return notFound('Conversation');
  if (!isValidId(messageId)) return notFound('Message');

  const message = await getVisibleMessage(conversation, session.userId, messageId);
  if (!message) return notFound('Message');
  return { ctx, session, tenantId, conversation, message };
}

/** "to Maria Santos": the conversation's other member. */
async function toWhom(conversation: ChatConversation, tenantId: string, meId: string) {
  if (conversation.kind === 'support') return `to ${SUPPORT_CONTACT.name}`;
  const other = conversation.members.find((m) => m.userId !== meId);
  return other ? `to ${await memberName(tenantId, other.userId)}` : 'in a conversation';
}

/** Edit your own message, shortly after sending it. */
export async function PATCH(request: NextRequest, { params }: Params) {
  try {
    const loaded = await loadMessage(params);
    if (loaded instanceof NextResponse) return loaded;
    const { ctx, session, tenantId, conversation } = loaded;
    let { message } = loaded;

    if (message.senderId !== session.userId) {
      return NextResponse.json({ success: false, error: 'You can only edit your own messages' }, { status: 403 });
    }
    if (!canEditMessage({ createdAt: message.createdAt.toISOString(), deleted: Boolean(message.deletedAt) })) {
      return NextResponse.json({ success: false, error: 'This message can no longer be edited' }, { status: 409 });
    }

    const parsed = await parseBody(request, editMessageSchema);
    if (isValidationError(parsed)) return parsed;

    if (parsed.data.body !== message.body) {
      message = await editMessageBody(message, parsed.data.body);
      // That it changed, not what it said: the text stays on the message.
      await logChatChange(ctx, request, {
        action: 'update',
        resourceId: message.id,
        description: `Edited a message sent ${await toWhom(conversation, tenantId, session.userId)}`,
        metadata: { conversationId: conversation.id, sentAt: message.createdAt.toISOString() },
      });
    }

    return NextResponse.json({ success: true, data: toChatMessage(message) });
  } catch (error: any) {
    console.error('Error editing message:', error);
    return NextResponse.json({ success: false, error: 'Failed to edit message' }, { status: 500 });
  }
}

/**
 * Delete a message.
 * - `?for=everyone`: the sender removes it for both members (shown as "Message deleted").
 * - otherwise: removes it from the caller's view only.
 */
export async function DELETE(request: NextRequest, { params }: Params) {
  try {
    const loaded = await loadMessage(params);
    if (loaded instanceof NextResponse) return loaded;
    const { ctx, session, tenantId, conversation } = loaded;
    let { message } = loaded;

    if (request.nextUrl.searchParams.get('for') !== 'everyone') {
      await hideMessageFor(message.id, session.userId);
      return NextResponse.json({ success: true, data: null });
    }

    if (message.senderId !== session.userId) {
      return NextResponse.json({ success: false, error: 'You can only delete your own messages for everyone' }, { status: 403 });
    }

    if (!message.deletedAt) {
      // Marked deleted, the preview changed, and off the recipient's unread count if they
      // hadn't read it: they can no longer see it.
      const result = await deleteMessageForEveryone(message, DELETED_MESSAGE_PREVIEW, { exceptUserId: session.userId });
      message = result.message;
      if (result.changed) {
        await noteStaffMessageWithdrawn(conversation, message.createdAt);
        await logChatChange(ctx, request, {
          action: 'delete',
          resourceId: message.id,
          description: `Deleted a message for everyone, sent ${await toWhom(conversation, tenantId, session.userId)}`,
          metadata: { conversationId: conversation.id, sentAt: message.createdAt.toISOString() },
        });
      }
    }

    return NextResponse.json({ success: true, data: toChatMessage(message) });
  } catch (error: any) {
    console.error('Error deleting message:', error);
    return NextResponse.json({ success: false, error: 'Failed to delete message' }, { status: 500 });
  }
}
