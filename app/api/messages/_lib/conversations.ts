import 'server-only';
import { chatUsers, type ChatConversation, type MessageRow } from '@/lib/data/chat';
import { SUPPORT_CONTACT, SUPPORT_ID, type ChatMessage, type ChatUser, type ConversationSummary } from '@/lib/messaging';

export { findMemberConversation } from '@/lib/data/chat';

export function toChatMessage(m: MessageRow): ChatMessage {
  const deleted = Boolean(m.deletedAt);
  return {
    id: m.id,
    senderId: m.fromSupport ? SUPPORT_ID : String(m.senderId),
    body: deleted ? '' : m.body,
    createdAt: new Date(m.createdAt).toISOString(),
    updatedAt: new Date(m.updatedAt ?? m.createdAt).toISOString(),
    editedAt: m.editedAt && !deleted ? new Date(m.editedAt).toISOString() : null,
    deleted,
  };
}

async function loadChatUsers(tenantId: string, ids: string[]) {
  const rows = await chatUsers(tenantId, ids);
  const byId = new Map<string, ChatUser>();
  for (const u of rows) byId.set(u.id, { id: u.id, name: u.name, role: u.roleLabel || u.roleName || '' });
  return byId;
}

/** Shape conversations for the caller: the other member's profile, last message, own unread count. */
export async function serializeConversations(tenantId: string, meId: string, conversations: ChatConversation[]): Promise<ConversationSummary[]> {
  const otherIds = new Set<string>();
  for (const c of conversations) {
    if (c.kind === 'support') continue;
    const other = c.members.find((m) => m.userId !== meId);
    if (other) otherIds.add(other.userId);
  }
  const users = await loadChatUsers(tenantId, [...otherIds]);

  return conversations.map((c) => {
    const me = c.members.find((m) => m.userId === meId);
    const otherId = c.members.find((m) => m.userId !== meId)?.userId ?? '';
    // Nothing sent since the caller deleted the conversation: it reads as empty to them
    const cleared = Boolean(me?.clearedAt && c.lastMessageAt && c.lastMessageAt <= me.clearedAt);
    return {
      id: c.id,
      other: c.kind === 'support' ? SUPPORT_CONTACT : users.get(otherId) ?? { id: otherId, name: 'Former staff member', role: '' },
      lastMessage:
        c.lastMessageBody && !cleared
          ? {
              body: c.lastMessageBody,
              senderId: c.lastMessageSenderId ?? SUPPORT_ID,
              createdAt: new Date(c.lastMessageCreatedAt ?? c.lastMessageAt ?? 0).toISOString(),
            }
          : null,
      lastMessageAt: c.lastMessageAt && !cleared ? new Date(c.lastMessageAt).toISOString() : null,
      unread: me?.unread ?? 0,
    };
  });
}
