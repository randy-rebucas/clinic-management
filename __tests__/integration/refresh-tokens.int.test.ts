import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { refreshTokens } from '@/lib/db/schema';
import {
  consumeRefreshToken,
  findRefreshTokenSubject,
  issueRefreshToken,
  REFRESH_REUSE_GRACE_MS,
  revokeRefreshToken,
} from '@/app/lib/refresh-tokens';
import { resetDb } from './db';

const db = () => getDb();
const SUBJECT = newId();
const ACCOUNT = newId();
const TENANT = newId();

const familyRows = (family: string) => db().select().from(refreshTokens).where(eq(refreshTokens.family, family));

beforeEach(resetDb);
afterAll(closeDb);

describe('refresh tokens', () => {
  it('stores only a hash, with the scope, and spends a token exactly once', async () => {
    const token = await issueRefreshToken('patient', SUBJECT, 3, 'fam-1', { tid: TENANT, acc: ACCOUNT, rel: 'guardian', av: 2, pwc: true });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await familyRows('fam-1');
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.tokenHash).not.toContain(token);
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now());

    expect(await findRefreshTokenSubject(token, 'patient')).toEqual({ subjectId: SUBJECT, sessionVersion: 3, rel: 'guardian', acc: ACCOUNT });
    expect(await findRefreshTokenSubject(token, 'user')).toBeNull();

    expect(await consumeRefreshToken(token, 'patient')).toEqual({
      ok: true,
      value: { subjectId: SUBJECT, sessionVersion: 3, family: 'fam-1', tid: TENANT, acc: ACCOUNT, av: 2, rel: 'guardian', pwc: true },
    });
    expect(await findRefreshTokenSubject(token, 'patient')).toBeNull();
  });

  it('leaves out scope parts that need an account when there is none', async () => {
    const token = await issueRefreshToken('patient', SUBJECT, 0, 'fam-2', { rel: 'guardian', av: 5, pwc: true });
    expect(await consumeRefreshToken(token, 'patient')).toEqual({ ok: true, value: { subjectId: SUBJECT, sessionVersion: 0, family: 'fam-2' } });
  });

  it('starts a new family when none is given', async () => {
    await issueRefreshToken('user', SUBJECT, 0);
    await issueRefreshToken('user', SUBJECT, 0);
    const families = new Set((await db().select().from(refreshTokens)).map((r) => r.family));
    expect(families.size).toBe(2);
  });

  it('lets a spent token rotate again within the grace period, cancelling the unused successor', async () => {
    const first = await issueRefreshToken('patient', SUBJECT, 4, 'fam-7');
    expect((await consumeRefreshToken(first, 'patient')).ok).toBe(true);
    const successor = await issueRefreshToken('patient', SUBJECT, 4, 'fam-7');

    expect(await consumeRefreshToken(first, 'patient')).toEqual({ ok: true, value: { subjectId: SUBJECT, sessionVersion: 4, family: 'fam-7' } });
    expect(await consumeRefreshToken(successor, 'patient')).toEqual({ ok: false, code: 'REFRESH_INVALID' });
  });

  it('treats a replay after the grace period as reuse and revokes the whole family', async () => {
    const first = await issueRefreshToken('user', SUBJECT, 1, 'fam-8');
    await consumeRefreshToken(first, 'user');
    const live = await issueRefreshToken('user', SUBJECT, 1, 'fam-8');
    // The first token was spent longer ago than the grace period.
    const [spent] = (await familyRows('fam-8')).filter((r) => r.usedAt);
    await db().update(refreshTokens).set({ usedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 1_000) }).where(eq(refreshTokens.id, spent.id));

    expect(await consumeRefreshToken(first, 'user')).toEqual({ ok: false, code: 'REFRESH_REUSED' });
    expect((await familyRows('fam-8')).every((r) => r.revokedAt)).toBe(true);
    expect(await consumeRefreshToken(live, 'user')).toEqual({ ok: false, code: 'REFRESH_INVALID' });
  });

  it('reports unknown, expired or wrong-kind tokens as invalid without revoking anything', async () => {
    expect(await consumeRefreshToken('c'.repeat(43), 'patient')).toEqual({ ok: false, code: 'REFRESH_INVALID' });
    const token = await issueRefreshToken('patient', SUBJECT, 0, 'fam-3');
    expect(await consumeRefreshToken(token, 'user')).toEqual({ ok: false, code: 'REFRESH_INVALID' });
    await db().update(refreshTokens).set({ expiresAt: new Date(Date.now() - 60_000) });
    expect(await consumeRefreshToken(token, 'patient')).toEqual({ ok: false, code: 'REFRESH_INVALID' });
    expect((await familyRows('fam-3'))[0].revokedAt).toBeNull();
  });

  it('sign-out revokes the token family', async () => {
    const a = await issueRefreshToken('patient', SUBJECT, 0, 'fam-4');
    await issueRefreshToken('patient', SUBJECT, 0, 'fam-4');
    await revokeRefreshToken(a, 'patient');
    expect((await familyRows('fam-4')).every((r) => r.revokedAt)).toBe(true);
    expect(await consumeRefreshToken(a, 'patient')).toEqual({ ok: false, code: 'REFRESH_INVALID' });
  });

  it('refuses a subject that is not an id', async () => {
    await expect(issueRefreshToken('user', 'nope', 0)).rejects.toThrow();
  });
});
