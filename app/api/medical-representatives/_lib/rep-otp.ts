import 'server-only';
import { repsByVerifiedPhone } from '@/lib/data/reps';
import { phoneVariants } from '@/app/api/patients/auth/shared';

/** How long a texted sign-in code works (lib/otp's fixed lifetime). */
export { OTP_EXPIRY_MINUTES as REP_LOGIN_CODE_MINUTES } from '@/lib/otp';

/**
 * Reps who can sign in by a code texted to this number: only numbers proven with a code at sign-up
 * (`phoneVerifiedAt`). A number a clinic or the web form typed in was never checked, and a typo
 * there must not hand a stranger the account. At most two are read: two means "ambiguous".
 */
export async function findRepsByVerifiedPhone(phone: string) {
  const rows = await repsByVerifiedPhone(phoneVariants(phone), 2);
  return rows.map((r) => ({ ...r, _id: r.id }));
}

export function repLoginCodeMessage(code: string, minutes: number): string {
  return `Your eMedRoute sign-in code is ${code}. It expires in ${minutes} minutes. Never share this code.`;
}
