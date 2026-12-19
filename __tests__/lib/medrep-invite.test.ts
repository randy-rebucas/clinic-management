import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/data/reps', () => ({ claimDeferredInvite: vi.fn() }));
vi.mock('@/lib/user-invite', () => ({
  generateInviteToken: () => ({ token: 'raw', tokenHash: 'hash', expiresAt: new Date(0) }),
  sendSetPasswordEmail: vi.fn(),
}));

import { claimDeferredInvite } from '@/lib/data/reps';
import { sendSetPasswordEmail } from '@/lib/user-invite';
import { sendDeferredRepInvite } from '@/lib/medrep-invite';

describe('sendDeferredRepInvite', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sends the held invite with the token it stored when clearing the flag', async () => {
    vi.mocked(claimDeferredInvite).mockResolvedValue({ email: 'ana@example.com', name: 'Ana Cruz' });
    await sendDeferredRepInvite('r1');

    expect(claimDeferredInvite).toHaveBeenCalledWith('r1', { tokenHash: 'hash', expiresAt: new Date(0) });
    expect(sendSetPasswordEmail).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'ana@example.com', name: 'Ana Cruz', token: 'raw', tenantId: null, kind: 'invite' })
    );
  });

  it('does nothing for a repeat webhook or a rep invited at creation', async () => {
    vi.mocked(claimDeferredInvite).mockResolvedValue(null);
    await sendDeferredRepInvite('r1');
    expect(sendSetPasswordEmail).not.toHaveBeenCalled();
  });
});
