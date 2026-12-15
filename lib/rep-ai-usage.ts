import 'server-only';
import { addAiTokens, aiActionsUsed, releaseAiActionRow, reserveAiActionRow } from '@/lib/data/reps';
import { getPlatformFees, getPlanPricing } from '@/lib/platform-config';
import { hasActivePro, type RepPlan } from '@/lib/rep-billing';

/**
 * The rep AI assistant's monthly allowance. Every rep gets `repAiFreeActions` a month (a taste);
 * Pro gets `repAiProActions` (fair use). An action is one AI answer the rep asked for: a drafted
 * visit note, or a pre-visit brief made fresh (a saved brief reopened is free). Months run on
 * Manila time, the rep app's calendar.
 *
 * An action is reserved before the model is called and given back if the call fails, so a rep
 * never pays for an error and two taps at once can't both slip past the limit.
 */

export type RepAiFeature = 'visitNote' | 'visitBrief';

/** The rep's login id (a string, or anything that prints as one). */
type RepUserId = string | { toString(): string };

/** "YYYY-MM" in Asia/Manila (UTC+8, no daylight saving). */
export function manilaMonth(now = new Date()): string {
  return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

/** The first day of the next Manila month, as "YYYY-MM-DD": when the allowance resets. */
export function nextMonthStart(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

export interface RepAiAllowance {
  plan: RepPlan;
  limit: number;
  used: number;
  remaining: number;
  /** When the count starts over ("YYYY-MM-DD", Manila). */
  resetsOn: string;
  /** Pro's monthly price; 0 when Pro isn't sold. */
  proMonthly: number;
  proYearly: number;
  proActions: number;
}

export async function repAiAllowance(
  userId: RepUserId,
  profile: { subscription?: { plan?: string; expiresAt?: Date | string | null } },
  now = new Date()
): Promise<RepAiAllowance> {
  const month = manilaMonth(now);
  const [fees, pricing, used] = await Promise.all([getPlatformFees(), getPlanPricing(), aiActionsUsed(String(userId), month)]);
  const pro = hasActivePro(profile, now);
  const limit = pro ? fees.repAiProActions : fees.repAiFreeActions;
  return {
    plan: pro ? 'pro' : 'standard',
    limit,
    used,
    remaining: Math.max(0, limit - used),
    resetsOn: nextMonthStart(month),
    proMonthly: fees.medrepProMonthlyFee,
    proYearly: fees.medrepProMonthlyFee * pricing.yearlyMonths,
    proActions: fees.repAiProActions,
  };
}

/**
 * Take one action from this month's allowance. False when it's used up: the upsert only adds to
 * a row under the limit, in one statement, so two taps at once can't both pass.
 */
export async function reserveAiAction(userId: RepUserId, limit: number, feature: RepAiFeature, now = new Date()): Promise<boolean> {
  if (limit <= 0) return false;
  return reserveAiActionRow(String(userId), manilaMonth(now), limit, feature);
}

/** Give back a reserved action (the model call failed). */
export async function releaseAiAction(userId: RepUserId, feature: RepAiFeature, now = new Date()): Promise<void> {
  await releaseAiActionRow(String(userId), manilaMonth(now), feature).catch((e) => console.error('Rep AI: could not release an action', e));
}

/** Add the tokens a call used, for cost tracking. Never fails the request. */
export async function recordAiTokens(userId: RepUserId, usage: { input: number; output: number }, now = new Date()): Promise<void> {
  await addAiTokens(String(userId), manilaMonth(now), usage).catch((e) => console.error('Rep AI: could not record tokens', e));
}
