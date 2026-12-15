import { claimDeferredInvite } from '@/lib/data/reps';
import { generateInviteToken, sendSetPasswordEmail } from '@/lib/user-invite';

/**
 * Send the set-password invite held back at signup, once. The flag is cleared in the same update
 * that finds the rep, so a repeated payment webhook can't invite twice, and reps who were invited
 * at creation never match: a second invite would replace the link they already have.
 */
export async function sendDeferredRepInvite(repId: string | { toString(): string }): Promise<void> {
  const invite = generateInviteToken();
  const to = await claimDeferredInvite(String(repId), { tokenHash: invite.tokenHash, expiresAt: invite.expiresAt });
  if (!to) return;
  await sendSetPasswordEmail({ email: to.email, name: to.name, token: invite.token, tenantId: null, kind: 'invite' });
}
