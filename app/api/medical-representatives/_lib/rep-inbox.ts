import 'server-only';
import { countOwnNotifications, type NotificationRow } from '@/lib/data/notifications';

/** The rep's own notifications that haven't expired, in any clinic (reps have none). */
export const repInbox = (userId: string) => ({ userId });

export function unreadCount(userId: string): Promise<number> {
  return countOwnNotifications(repInbox(userId), { read: false });
}

export interface InboxItem {
  id: string;
  kind: string;
  title: string;
  message: string;
  screen: string | null;
  entityId: string | null;
  read: boolean;
  createdAt: Date;
}

/** A stored notification as the rep app shows it. Older records carry no kind/screen metadata. */
export function toInboxItem(n: Pick<NotificationRow, 'id' | 'type' | 'title' | 'message' | 'metadata' | 'read' | 'createdAt'>): InboxItem {
  const meta = n.metadata ?? {};
  const support = n.type === 'support';
  const kind = typeof meta.kind === 'string' ? meta.kind : support ? 'support' : 'system';
  const screen = typeof meta.screen === 'string' ? meta.screen : support ? 'support' : null;
  const entity = meta.id ?? (support ? meta.supportRequestId : undefined);
  return {
    id: n.id,
    kind,
    title: n.title,
    message: n.message,
    screen,
    entityId: entity ? String(entity) : null,
    read: !!n.read,
    createdAt: n.createdAt,
  };
}
