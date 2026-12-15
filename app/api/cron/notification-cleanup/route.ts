import { NextRequest, NextResponse } from 'next/server';
import { requireCron } from '@/lib/cron-auth';
import { deleteOldNotifications } from '@/lib/data/notifications';
import { deleteOldSmsMessages } from '@/lib/data/sms';
import { deleteStalePendingPurchases } from '@/lib/data/voucher-purchases';
import { deleteExpiredRows } from '@/lib/data/expired-rows';

export const maxDuration = 300;

/**
 * Notification Cleanup Cron Job
 *
 * - Deletes read notifications older than 30 days.
 * - Deletes unread notifications older than 90 days.
 * - Deletes expired ones (`expiresAt` passed), which Mongo's TTL index used to remove.
 * - Deletes the SMS send log older than 60 days (also a Mongo TTL before).
 * - Deletes unpaid online eMCR voucher checkouts older than 30 days (a Mongo partial TTL before).
 * - Deletes the other rows Mongo's TTL indexes removed (lib/data/expired-rows.ts): expired refresh
 *   tokens, phone codes, platform nonces, idempotency keys and rep sign-ups; pending subscription
 *   checkouts after 2 hours; webhook deliveries after 30 days; patient messages after 365 days.
 */
export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  try {
    const readCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const unreadCutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

    const deletedCount = await deleteOldNotifications(readCutoff, unreadCutoff);
    const smsDeleted = await deleteOldSmsMessages(new Date(Date.now() - 60 * 24 * 60 * 60 * 1000));
    const voucherCheckoutsDeleted = await deleteStalePendingPurchases(readCutoff);
    const expired = await deleteExpiredRows();

    return NextResponse.json({
      success: true,
      message: 'Notification cleanup processed',
      data: { deletedCount, smsDeleted, voucherCheckoutsDeleted, expired },
    });
  } catch (error) {
    console.error('[Cron] notification-cleanup error:', error);
    return NextResponse.json({ success: false, error: 'Failed to clean up notifications' }, { status: 500 });
  }
}
