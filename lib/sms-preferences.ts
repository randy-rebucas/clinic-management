import { getSmsPreferenceRow, upsertSmsPreference, type SmsPreferenceSource } from '@/lib/data/sms';
import { forgetSmsState } from '@/lib/sms-policy';

type Change = {
  /** E.164. */
  phone: string;
  /** Null means every clinic. */
  tenantId: string | { toString(): string } | null;
  optedOut?: boolean;
  promoOptIn?: boolean;
  source: SmsPreferenceSource;
};

export async function setSmsPreference({ phone, tenantId, optedOut, promoOptIn, source }: Change): Promise<void> {
  const tenant = tenantId ? String(tenantId) : null;
  await upsertSmsPreference({ phone, tenantId: tenant, optedOut, promoOptIn, source });
  // Other instances catch up within the policy's one-minute cache.
  forgetSmsState(tenant);
}

export async function getSmsPreference(phone: string, tenantId: string | { toString(): string } | null) {
  const row = await getSmsPreferenceRow(phone, tenantId ? String(tenantId) : null);
  return { optedOut: !!row?.optedOut, promoOptIn: !!row?.promoOptIn };
}
