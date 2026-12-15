import 'server-only';
import { randomBytes } from 'crypto';
import { decryptData, encryptData } from '@/lib/encryption';
import { getPlatformFees } from '@/lib/platform-config';
import { createCheckoutSession, isPayMongoConfigured, paidTotal, retrieveCheckoutSession, type CheckoutSession } from '@/lib/paymongo';
import { escapeHtml, isEmailConfigured, sendEmail } from '@/lib/email';
import { ACTIVATION_DAYS, formatActivationCode, generateActivationCode, hashActivationCode } from '@/lib/emcr/activation';
import {
  activationCodeStatus,
  applyPaidVoucherPurchase,
  createVoucherPurchase,
  getVoucherPurchase,
  getVoucherPurchaseByToken,
  markVoucherEmailed,
  setVoucherCheckout,
} from '@/lib/data/voucher-purchases';

/**
 * eMCR activation bought online at /voucher, paid through the platform's PayMongo account at the
 * voucher face value (Platform → Configuration → fees). The code is drawn when checkout starts
 * and kept encrypted on the purchase; it becomes redeemable only when the payment is applied,
 * which writes its activation_codes row. The return page (/voucher/<token>) and an email show it.
 *
 * Applying is idempotent: lib/data/voucher-purchases holds the purchase row while it writes the
 * code, so a webhook and the return page applying the same payment at once write one code and
 * flip the purchase once.
 */

export type StartResult =
  | { ok: true; checkoutUrl: string }
  | { ok: false; status: number; error: string };

export async function startVoucherPurchase(email: string, origin: string): Promise<StartResult> {
  if (!(await isPayMongoConfigured())) return { ok: false, status: 503, error: 'Online payment isn’t available right now. Please buy a voucher at your clinic.' };
  const { voucherFaceValue } = await getPlatformFees();
  // PayMongo's smallest charge is ₱20.
  if (!(voucherFaceValue >= 20)) return { ok: false, status: 503, error: 'Online vouchers aren’t on sale right now. Please buy one at your clinic.' };

  const token = randomBytes(24).toString('base64url');
  const purchase = await createVoucherPurchase({
    token,
    email,
    amount: voucherFaceValue,
    days: ACTIVATION_DAYS,
    codeEncrypted: encryptData(generateActivationCode()),
  });

  const base = origin.replace(/\/$/, '');
  const session = await createCheckoutSession({
    name: 'eMCR activation voucher (1 year)',
    amount: voucherFaceValue,
    description: 'One year of the eMCR patient app. Your activation code appears after payment and is emailed to you.',
    referenceNumber: `EMCR-${purchase.id.slice(-8).toUpperCase()}`,
    successUrl: `${base}/voucher/${token}`,
    cancelUrl: `${base}/voucher?cancelled=1`,
    metadata: { purpose: 'emcr-voucher', purchaseId: purchase.id, amount: String(voucherFaceValue) },
    email,
  });
  await setVoucherCheckout(purchase.id, session.id);
  return { ok: true, checkoutUrl: session.checkoutUrl };
}

export type ApplyVoucherResult = { ok: true; applied: boolean } | { ok: false; retry: boolean; error: string };

/** Apply a paid checkout (from a signed webhook, or read back from PayMongo) to its purchase. */
export async function applyVoucherPurchasePayment(
  m: Record<string, string>,
  paid: number,
  paymentId: string,
  checkoutSessionId: string
): Promise<ApplyVoucherResult> {
  const purchaseId = m.purchaseId;
  const purchase = purchaseId ? await getVoucherPurchase(purchaseId) : null;
  if (!purchaseId || !purchase) {
    return purchaseId && /^[a-f\d]{24}$/i.test(purchaseId)
      ? { ok: false, retry: false, error: `Voucher purchase ${purchaseId} not found (paid ${paid}, payment ${paymentId})` }
      : { ok: false, retry: false, error: 'Voucher checkout without its purchase' };
  }
  if (purchase.status === 'paid') return { ok: true, applied: false };

  const code = decryptData(purchase.codeEncrypted);
  const r = await applyPaidVoucherPurchase(purchase.id, {
    paid,
    paymentId,
    checkoutSessionId,
    codeHash: hashActivationCode(code),
    last4: code.slice(-4),
  });
  if (!r.ok) {
    const error =
      r.error === 'other_checkout'
        ? `Voucher purchase ${purchaseId} paid through another checkout ${checkoutSessionId}`
        : r.error === 'underpaid'
          ? `Voucher paid ${paid}, price is ${purchase.amount}`
          : r.error === 'code_collision'
            ? `Voucher purchase ${purchaseId}: its code collides with another code`
            : `Voucher purchase ${purchaseId} not found (paid ${paid}, payment ${paymentId})`;
    return { ok: false, retry: false, error };
  }
  if (r.applied) {
    await emailVoucherCode(purchase.id, purchase.email, code, purchase.token).catch((error) =>
      console.error('eMCR voucher email failed:', error)
    );
  }
  return { ok: true, applied: r.applied };
}

/** Email the code to the buyer (or `email`). False when email isn't set up or the send failed. */
export async function emailVoucherCode(purchaseId: string, email: string, code: string, token: string): Promise<boolean> {
  if (!isEmailConfigured()) return false;
  const pretty = formatActivationCode(code);
  const base = (process.env.NEXT_PUBLIC_APP_URL || 'https://www.myclinicsoft.solutions').replace(/\/$/, '');
  const link = `${base}/voucher/${token}`;
  const r = await sendEmail({
    to: email,
    subject: 'Your eMCR activation code',
    text: [
      'Thank you for buying an eMCR activation voucher.',
      '',
      `Your activation code: ${pretty}`,
      '',
      'To activate: open the eMCR app, go to More → Activation, and enter the code (or scan the QR on this page:',
      link,
      ').',
      '',
      'The code gives one year of eMCR for you and the family members you manage. It can be used once.',
    ].join('\n'),
    html: `
      <p>Thank you for buying an eMCR activation voucher.</p>
      <p>Your activation code:</p>
      <p style="font-family: 'Courier New', monospace; font-size: 22px; font-weight: bold; letter-spacing: 2px;">${escapeHtml(pretty)}</p>
      <p>To activate: open the eMCR app, go to <strong>More → Activation</strong>, and enter the code.
      You can also <a href="${escapeHtml(link)}">open your voucher</a> and scan its QR code with the app.</p>
      <p style="color: #555;">The code gives one year of eMCR for you and the family members you manage. It can be used once, so keep it private.</p>`,
  });
  if (r.success) await markVoucherEmailed(purchaseId);
  return r.success;
}

export type PaymentCheck =
  | { state: 'paid' }
  | { state: 'unpaid'; checkoutStatus: string }
  | { state: 'no_checkout' }
  | { state: 'failed'; error: string };

/**
 * Ask PayMongo about a purchase still pending and apply the payment when there is one. Used by
 * the return page and by the platform's "Check payment" (a webhook that never arrived).
 */
export async function checkPendingPayment(purchase: { id: string; status: string; checkoutSessionId?: string | null }): Promise<PaymentCheck> {
  if (purchase.status === 'paid') return { state: 'paid' };
  if (!purchase.checkoutSessionId) return { state: 'no_checkout' };
  try {
    const session: CheckoutSession = await retrieveCheckoutSession(purchase.checkoutSessionId);
    const paid = paidTotal(session);
    if (paid <= 0) return { state: 'unpaid', checkoutStatus: session.status };
    const paymentId = session.payments.find((p) => p.status === 'paid')?.id ?? session.id;
    const r = await applyVoucherPurchasePayment(session.metadata, paid, paymentId, session.id);
    if (!r.ok) {
      console.error(`eMCR voucher ${purchase.id} not applied: ${r.error}`);
      return { state: 'failed', error: r.error };
    }
    return { state: 'paid' };
  } catch (error) {
    console.error('Checking an eMCR voucher payment failed:', error);
    return { state: 'failed', error: 'PayMongo didn’t answer.' };
  }
}

export type VoucherView =
  | { state: 'missing' }
  | { state: 'pending' }
  | { state: 'paid'; code: string; redeemed: boolean; email: string; days: number };

/**
 * What the return page shows for `token`. A purchase still pending is checked against PayMongo
 * (the buyer usually lands here before the webhook), and applied when it has been paid.
 */
export async function readVoucherPurchase(token: string): Promise<VoucherView> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return { state: 'missing' };
  let purchase = await getVoucherPurchaseByToken(token);
  if (!purchase) return { state: 'missing' };

  if (purchase.status === 'pending') {
    const check = await checkPendingPayment(purchase);
    if (check.state === 'paid') purchase = await getVoucherPurchaseByToken(token);
  }
  if (!purchase || purchase.status !== 'paid') return { state: 'pending' };

  return {
    state: 'paid',
    code: formatActivationCode(decryptData(purchase.codeEncrypted)),
    redeemed: (await activationCodeStatus(purchase.activationCodeId)) === 'redeemed',
    email: purchase.email,
    days: purchase.days,
  };
}
