import logger from '@/lib/logger';
import { removeUnpaidRepSignups } from '@/lib/data/reps';

/** Long past a PayMongo checkout. */
export const UNPAID_SIGNUP_DAYS = 14;
const BATCH_LIMIT = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Remove public rep signups that abandoned their online payment, freeing the address.
 *
 * `paymentAmount` is set only when a checkout was made, so reps waiting for the team to handle
 * their payment never match, and clinic-added reps carry clinics. A record with any payment,
 * team or linked activity stays too: this only clears signups nothing else depends on.
 */
export async function cleanupUnpaidRepSignups(now = new Date()): Promise<{ deleted: number; kept: number }> {
  const result = await removeUnpaidRepSignups(new Date(now.getTime() - UNPAID_SIGNUP_DAYS * DAY_MS), BATCH_LIMIT);
  if (result.deleted || result.kept) logger.info('Unpaid medical rep signups removed', result);
  return result;
}
