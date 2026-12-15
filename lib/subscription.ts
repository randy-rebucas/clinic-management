/**
 * Subscription utilities for checking tenant subscription status
 */

import { isPaidPlan, periodEndAfterPayment, type PaidPlan } from '@/lib/subscription-period';
import { currentOrderId } from '@/lib/subscription-order';
import { getPlanPricing } from '@/lib/platform-config';
import { cancelSubscriptionInvoice } from '@/lib/platform-invoice';
import {
  NON_EXPIRING_PLANS as NON_EXPIRING,
  applyOrderPayment,
  findOrder,
  getTenantSubscription,
  reverseTenantPayment,
  sponsorFor,
  type SubscriptionDoc,
} from '@/lib/data/subscriptions';

/** Plans that never expire. A missing expiresAt on any other plan means expired. */
const NON_EXPIRING_PLANS = new Set<string>(NON_EXPIRING);

export interface SubscriptionStatus {
  isActive: boolean;
  isExpired: boolean;
  isTrial: boolean;
  expiresAt: Date | null;
  plan: string | null;
  daysRemaining: number | null;
  status?: 'active' | 'cancelled' | 'expired';
}

/**
 * Check if tenant subscription is active and not expired
 */
export async function checkSubscriptionStatus(tenantId: string | { toString(): string }): Promise<SubscriptionStatus> {
  try {
    const tenant = await getTenantSubscription(String(tenantId));

    if (!tenant.found || !tenant.subscription) {
      return {
        isActive: false,
        isExpired: true,
        isTrial: false,
        expiresAt: null,
        plan: null,
        daysRemaining: null,
      };
    }

    const subscription = tenant.subscription;
    const now = new Date();
    const expiresAt = subscription.expiresAt ? new Date(subscription.expiresAt) : null;
    const isExpired = expiresAt ? expiresAt < now : !NON_EXPIRING_PLANS.has(subscription.plan ?? '');
    const isActive = subscription.status === 'active' && !isExpired;
    const isTrial = subscription.plan === 'trial';
    
    let daysRemaining: number | null = null;
    if (expiresAt && !isExpired) {
      const diffTime = expiresAt.getTime() - now.getTime();
      daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }

    return {
      isActive,
      isExpired,
      isTrial,
      expiresAt,
      plan: subscription.plan || null,
      daysRemaining,
      status: subscription.status || 'expired',
    };
  } catch (error) {
    console.error('Error checking subscription status:', error);
    return {
      isActive: false,
      isExpired: true,
      isTrial: false,
      expiresAt: null,
      plan: null,
      daysRemaining: null,
    };
  }
}

/**
 * Check if subscription requires redirect to subscription page
 */
export async function requiresSubscriptionRedirect(tenantId: string | { toString(): string }): Promise<boolean> {
  const status = await checkSubscriptionStatus(tenantId);
  
  // Check grace period
  const { checkGracePeriod } = await import('@/lib/subscription-grace-period');
  const gracePeriod = await checkGracePeriod(tenantId);
  
  // Don't redirect if in grace period (read-only access allowed)
  if (gracePeriod.isInGracePeriod) {
    return false;
  }
  
  return status.isExpired || (!status.isActive && status.plan === 'trial');
}

export interface CapturedPayment {
  transactionId?: string;
  amount?: number;
  currency?: string;
  payerEmail?: string;
}

export type ActivationResult =
  | { ok: true; alreadyApplied: boolean; subscription: SubscriptionDoc }
  | { ok: false; status: number; error: string };

/**
 * Apply a paid PayMongo checkout to the tenant's subscription.
 *
 * Idempotent: keyed by our order id (pm_…), so the confirm route, its retries and the
 * PayMongo webhook can all call it safely. Plan, cycle and
 * expected amount come from the SubscriptionOrder record created server-side, never from
 * the client.
 */
export async function activateSubscriptionFromOrder(
  orderId: string,
  payment: CapturedPayment
): Promise<ActivationResult> {
  const order = await findOrder(orderId);
  if (!order) return { ok: false, status: 404, error: 'Order not found' };

  if (typeof payment.amount === 'number' && payment.amount + 0.005 < Number(order.amount)) {
    console.error(`Subscription order ${orderId}: paid ${payment.amount} < expected ${order.amount}`);
    return { ok: false, status: 400, error: 'Captured amount does not match order' };
  }
  if (payment.currency && order.currency && payment.currency !== order.currency) {
    console.error(`Subscription order ${orderId}: currency ${payment.currency} != ${order.currency}`);
    return { ok: false, status: 400, error: 'Captured currency does not match order' };
  }

  // Read before the transaction: the price list (for the paid-until date) and the sponsor's name.
  const pricing = isPaidPlan(order.plan) ? await getPlanPricing() : null;
  const sponsor = order.sponsorshipId ? await sponsorFor(order.sponsorshipId) : null;

  // Extend from the later of now and the current expiry so paid-for days aren't lost.
  const r = await applyOrderPayment(order, payment, sponsor, (sub, now) =>
    periodEndAfterPayment(
      sub,
      order.billingCycle === 'yearly' ? 'yearly' : 'monthly',
      now,
      pricing ? { plan: order.plan as PaidPlan, pricing, months: order.months || undefined } : undefined
    )
  );
  if (r.status === 'no-tenant') return { ok: false, status: 404, error: 'Tenant not found' };
  return { ok: true, alreadyApplied: r.status === 'already', subscription: r.subscription };
}

/**
 * Take back the paid time of a subscription payment that was refunded in full or charged back
 * (PayMongo payment.refunded). The payment's period
 * comes off the paid-until date, and the plan is cancelled when nothing paid for is left. A
 * partial refund changes nothing. Idempotent: a payment already marked refunded is skipped.
 */
export async function reverseSubscriptionPayment(
  match: { transactionId?: string; orderId?: string },
  refunded: number | 'full'
): Promise<{ tenantId?: string; reversed: boolean }> {
  const r = await reverseTenantPayment(match, refunded, currentOrderId);
  if (r.reversed && r.payment) {
    await cancelSubscriptionInvoice(r.payment.orderId, refunded === 'full' ? 'Payment refunded or charged back' : 'Payment refunded').catch((error) =>
      console.error(`Cancelling the sales invoice for order ${r.payment!.orderId} failed`, error)
    );
  }
  return { tenantId: r.tenantId, reversed: r.reversed };
}
