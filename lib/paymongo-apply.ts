import 'server-only';
import { isHexId } from '@/lib/db/ids';
import { ensureSubscriptionOrder } from '@/lib/data/subscriptions';
import { activateRepPayment } from '@/lib/data/reps';
import { sendDeferredRepInvite } from '@/lib/medrep-invite';
import { activateSubscriptionFromOrder, type ActivationResult } from '@/lib/subscription';
import { scheduleSubscriptionInvoice } from '@/lib/platform-invoice';
import { isPaidPlan } from '@/lib/subscription-period';
import { paidTotal, type CheckoutSession } from '@/lib/paymongo';
import { applyRepSubscriptionPayment, applyTeamPayment } from '@/lib/rep-billing';
import { applySponsorshipPayment } from '@/lib/clinic-sponsorship';
import { applyVoucherPurchasePayment } from '@/lib/emcr/voucher-purchase';

export type ApplyResult = { ok: true; applied: boolean; detail?: string } | { ok: false; retry: boolean; error: string };

const isOid = (v: unknown): v is string => typeof v === 'string' && isHexId(v);

/**
 * Apply a paid PayMongo checkout to what it was for, once: a subscription period, a medical
 * rep's activation, a rep's own or team subscription, or an eMCR voucher. `session` must come from PayMongo (a signed webhook,
 * or retrieved with our secret key), so its metadata, which we set, can be trusted.
 * Safe to call again for the same session: each purpose checks it hasn't been applied.
 */
export async function applyPaidCheckout(session: CheckoutSession): Promise<ApplyResult> {
  const paid = paidTotal(session);
  if (paid <= 0) return { ok: true, applied: false, detail: 'not paid' };
  const m = session.metadata;
  const paymentId = session.payments.find((p) => p.status === 'paid')?.id ?? session.id;

  if (m.purpose === 'subscription') {
    const orderId = m.orderId;
    if (!orderId || !isOid(m.tenantId) || !isPaidPlan(m.plan)) return { ok: false, retry: false, error: 'Subscription checkout without its order details' };
    // The order record lapses after a while unpaid; the checkout's own details rebuild it.
    await ensureSubscriptionOrder({
      orderId,
      tenantId: m.tenantId,
      plan: m.plan,
      billingCycle: m.billingCycle === 'yearly' ? 'yearly' : 'monthly',
      amount: Number(m.amount) || paid,
      currency: 'PHP',
      provider: 'paymongo',
      gatewayId: session.id,
    });
    const r: ActivationResult = await activateSubscriptionFromOrder(orderId, { transactionId: paymentId, amount: paid, currency: 'PHP' });
    if (!r.ok) return { ok: false, retry: r.status === 409, error: r.error };
    // DevCom Digital's sales invoice for it, after the response (idempotent; also on a repeat).
    scheduleSubscriptionInvoice(orderId);
    return { ok: true, applied: !r.alreadyApplied };
  }

  if (m.purpose === 'clinic-sponsorship') {
    // A medical rep paying for a clinic's plan: the same subscription path, plus the sponsorship's record.
    const r = await applySponsorshipPayment(m, paid, paymentId, session.id);
    if (!r.ok) return r;
    scheduleSubscriptionInvoice(m.orderId);
    return { ok: true, applied: r.applied };
  }

  if (m.purpose === 'medrep') {
    if (!isOid(m.repId)) return { ok: false, retry: false, error: 'Activation checkout without its rep' };
    const fee = Number(m.amount) || 0;
    if (paid + 0.005 < fee) return { ok: false, retry: false, error: `Activation paid ${paid}, fee is ${fee}` };
    const activated = await activateRepPayment(m.repId, {
      reference: paymentId,
      method: `paymongo:${session.payments[0]?.method ?? 'checkout'}`,
      amount: paid,
    });
    if (activated) {
      // The payment stands even if the email doesn't go out.
      await sendDeferredRepInvite(m.repId).catch((error) => console.error('Rep invite after payment failed:', error));
    }
    return { ok: true, applied: activated };
  }

  if (m.purpose === 'medrep-subscription' || m.purpose === 'medrep-team') {
    const r = m.purpose === 'medrep-team' ? await applyTeamPayment(m, paid, paymentId) : await applyRepSubscriptionPayment(m, paid, paymentId);
    return r.ok ? { ok: true, applied: r.applied } : { ok: false, retry: false, error: r.error };
  }

  if (m.purpose === 'emcr-voucher') {
    // A patient buying an eMCR activation code at /voucher.
    return applyVoucherPurchasePayment(m, paid, paymentId, session.id);
  }

  return { ok: false, retry: false, error: `Unknown checkout purpose ${m.purpose}` };
}
