import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
// Database behavior is covered by __tests__/integration/refresh-tokens.int.test.ts; these cases
// must never reach it.
vi.mock('@/lib/db', () => ({ getDb: vi.fn(() => { throw new Error('no database here'); }) }));

import {
  consumeRefreshToken,
  findRefreshTokenSubject,
  revokeRefreshToken,
  readRefreshTokenFromBody,
} from '@/app/lib/refresh-tokens';

describe('refresh tokens', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects malformed tokens without touching the database', async () => {
    expect(await consumeRefreshToken('short', 'patient')).toEqual({ ok: false, code: 'REFRESH_INVALID' });
    expect(await consumeRefreshToken(undefined, 'patient')).toEqual({ ok: false, code: 'REFRESH_INVALID' });
    expect(await findRefreshTokenSubject('a b', 'user')).toBeNull();
    await expect(revokeRefreshToken(42, 'patient')).resolves.toBeUndefined();
  });

  it('reads an optional refreshToken from a request body', async () => {
    const withBody = new Request('http://x', { method: 'DELETE', body: JSON.stringify({ refreshToken: 'r' }) });
    expect(await readRefreshTokenFromBody(withBody)).toBe('r');
    expect(await readRefreshTokenFromBody(new Request('http://x', { method: 'DELETE' }))).toBeUndefined();
    const junk = new Request('http://x', { method: 'DELETE', body: 'not json' });
    expect(await readRefreshTokenFromBody(junk)).toBeUndefined();
  });
});
