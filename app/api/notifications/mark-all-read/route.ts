import { NextRequest, NextResponse } from 'next/server';
import { countOwnNotifications, markOwnNotificationsRead } from '@/lib/data/notifications';
import { requireNotificationScope, isNotificationScopeError } from '../_lib/scope';
import { GROUP_KEYS, NOTIFICATION_GROUPS, type NotificationGroup } from '@/lib/notification-kinds';
import { readJson } from '@/lib/api/validate';

/** POST /api/notifications/mark-all-read — every unread one, or only one group's (`{ group }`). */
export async function POST(request: NextRequest) {
  const scope = await requireNotificationScope();
  if (isNotificationScopeError(scope)) return scope;

  const body = await readJson(request).catch(() => null);
  const group = body?.group as NotificationGroup | undefined;

  try {
    const types = group && GROUP_KEYS.includes(group) ? NOTIFICATION_GROUPS[group].types : undefined;
    const updatedCount = await markOwnNotificationsRead(scope.owner, { types });
    const unreadCount = await countOwnNotifications(scope.owner, { read: false });

    return NextResponse.json({
      success: true,
      data: { updatedCount, unreadCount },
    });
  } catch (error) {
    console.error('Error marking notifications as read:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to mark notifications as read' },
      { status: 500 }
    );
  }
}
