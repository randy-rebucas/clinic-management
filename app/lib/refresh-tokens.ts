import 'server-only';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { and, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { refreshTokens } from '@/lib/db/schema';

/** Refresh tokens live 60 days; each use rotates to a fresh 60-day token. */
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 24 * 60 * 60;

/**
 * A spent token presented again this soon after use is a retry by a client that lost the
 * reply, not a copy; see `consumeRefreshToken`.
 */
export const REFRESH_REUSE_GRACE_MS = 60_000;

export type RefreshSubjectType = 'patient' | 'user';

const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Issue a refresh token for a mobile sign-in. Pass `family` when rotating so reuse of any
 * earlier token in the chain can revoke the whole chain. `scope.tid` (patients) is the clinic
 * scope of the sign-in; the refresh endpoint copies it into every token it mints.
 */
export async function issueRefreshToken(
  subjectType: RefreshSubjectType,
  subjectId: string | { toString(): string },
  sessionVersion: number,
  family: string = randomUUID(),
  scope: { tid?: string | null; acc?: string | null; rel?: 'guardian' | null; av?: number; pwc?: boolean } = {}
): Promise<string> {
  const subject = String(subjectId);
  if (!isHexId(subject)) throw new Error('Refresh token subject must be a 24-hex id');
  const token = randomBytes(32).toString('base64url');
  const acc = scope.acc ? String(scope.acc) : null;
  await getDb().insert(refreshTokens).values({
    id: newId(),
    tokenHash: hashToken(token),
    family,
    subjectType,
    subjectId: subject,
    sessionVersion,
    scopeTenantId: scope.tid ? String(scope.tid) : null,
    scopeAccountId: acc,
    scopeRel: acc && scope.rel === 'guardian' ? 'guardian' : null,
    scopeAccountVersion: acc && typeof scope.av === 'number' ? scope.av : null,
    scopePasswordChange: acc && scope.pwc ? true : null,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000),
  });
  return token;
}

export type ConsumedRefreshToken = {
  subjectId: string;
  sessionVersion: number;
  family: string;
  /** Clinic scope the chain was issued with (patients); absent = unscoped. */
  tid?: string;
  /** eMCR account and holder relation the chain was issued with (patients). */
  acc?: string;
  rel?: 'guardian';
  /** EmcrAccount.sessionVersion the chain was issued with (chains with `acc`; 0 when not recorded). */
  av?: number;
  /** The chain began with a clinic's temporary password: its tokens owe a password change. */
  pwc?: true;
};

export type ConsumeResult =
  | { ok: true; value: ConsumedRefreshToken }
  | { ok: false; code: 'REFRESH_INVALID' | 'REFRESH_REUSED' };

/**
 * Spend a refresh token (single use). A token that was already spent is a sign it was copied:
 * the whole family is revoked and the caller must sign in again, unless it is presented again
 * within `REFRESH_REUSE_GRACE_MS` of its use (a lost reply). The caller still has to check
 * that the subject is active and that `sessionVersion` is current before issuing new tokens.
 */
export async function consumeRefreshToken(
  rawToken: unknown,
  subjectType: RefreshSubjectType
): Promise<ConsumeResult> {
  if (typeof rawToken !== 'string' || !TOKEN_FORMAT.test(rawToken)) {
    return { ok: false, code: 'REFRESH_INVALID' };
  }
  const db = getDb();
  const tokenHash = hashToken(rawToken);
  const now = new Date();
  const byToken = and(eq(refreshTokens.tokenHash, tokenHash), eq(refreshTokens.subjectType, subjectType));

  const [row] = await db
    .update(refreshTokens)
    .set({ usedAt: now })
    .where(and(byToken, isNull(refreshTokens.usedAt), isNull(refreshTokens.revokedAt), gt(refreshTokens.expiresAt, now)))
    .returning();
  if (row) return { ok: true, value: consumedValue(row) };

  const [spent] = await db.select().from(refreshTokens).where(and(byToken, isNotNull(refreshTokens.usedAt)));
  if (spent) {
    // The app lost the reply to its last refresh (dropped connection, app killed before it
    // saved) and is retrying with the token it still holds. Within the grace period that isn't
    // theft: cancel the successor it never received and let it rotate again.
    const withinGrace =
      !spent.revokedAt &&
      !!spent.usedAt &&
      now.getTime() - spent.usedAt.getTime() < REFRESH_REUSE_GRACE_MS &&
      spent.expiresAt > now;
    if (withinGrace) {
      await db
        .update(refreshTokens)
        .set({ revokedAt: now })
        .where(and(eq(refreshTokens.family, spent.family), isNull(refreshTokens.usedAt), isNull(refreshTokens.revokedAt)));
      return { ok: true, value: consumedValue(spent) };
    }
    await revokeRefreshFamily(spent.family);
    return { ok: false, code: 'REFRESH_REUSED' };
  }
  return { ok: false, code: 'REFRESH_INVALID' };
}

type RefreshTokenRow = typeof refreshTokens.$inferSelect;

function consumedValue(row: RefreshTokenRow): ConsumedRefreshToken {
  return {
    subjectId: row.subjectId,
    sessionVersion: row.sessionVersion ?? 0,
    family: row.family,
    ...(row.scopeTenantId ? { tid: row.scopeTenantId } : {}),
    ...(row.scopeAccountId ? { acc: row.scopeAccountId, av: row.scopeAccountVersion ?? 0 } : {}),
    ...(row.scopeAccountId && row.scopeRel === 'guardian' ? { rel: 'guardian' as const } : {}),
    ...(row.scopeAccountId && row.scopePasswordChange ? { pwc: true as const } : {}),
  };
}

export async function revokeRefreshFamily(family: string): Promise<void> {
  await getDb()
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.family, family), isNull(refreshTokens.revokedAt)));
}

/**
 * Revoke one refresh token and its chain (sign-out on this device). Holding the token is the
 * proof, so this works even after the access token has expired.
 */
export async function revokeRefreshToken(
  rawToken: unknown,
  subjectType: RefreshSubjectType
): Promise<void> {
  if (typeof rawToken !== 'string' || !TOKEN_FORMAT.test(rawToken)) return;
  const [row] = await getDb()
    .select({ family: refreshTokens.family })
    .from(refreshTokens)
    .where(and(eq(refreshTokens.tokenHash, hashToken(rawToken)), eq(refreshTokens.subjectType, subjectType)));
  if (row) await revokeRefreshFamily(row.family);
}

/**
 * Who a still-live refresh token belongs to (unused, unrevoked, unexpired), without spending it.
 * Lets sign-out identify the caller when their access token has already expired. The caller
 * must still check `sessionVersion` against the subject's current version.
 */
export async function findRefreshTokenSubject(
  rawToken: unknown,
  subjectType: RefreshSubjectType
): Promise<{ subjectId: string; sessionVersion: number; rel?: 'guardian'; acc?: string } | null> {
  if (typeof rawToken !== 'string' || !TOKEN_FORMAT.test(rawToken)) return null;
  const now = new Date();
  const [row] = await getDb()
    .select({
      subjectId: refreshTokens.subjectId,
      sessionVersion: refreshTokens.sessionVersion,
      scopeRel: refreshTokens.scopeRel,
      scopeAccountId: refreshTokens.scopeAccountId,
    })
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.tokenHash, hashToken(rawToken)),
        eq(refreshTokens.subjectType, subjectType),
        isNull(refreshTokens.usedAt),
        isNull(refreshTokens.revokedAt),
        gt(refreshTokens.expiresAt, now)
      )
    );
  return row
    ? {
        subjectId: row.subjectId,
        sessionVersion: row.sessionVersion ?? 0,
        ...(row.scopeRel ? { rel: row.scopeRel } : {}),
        ...(row.scopeAccountId ? { acc: row.scopeAccountId } : {}),
      }
    : null;
}

/** Read `{ refreshToken }` from an optional JSON body (e.g. on DELETE). Never throws. */
export async function readRefreshTokenFromBody(request: Request): Promise<string | undefined> {
  try {
    const text = await request.text();
    if (!text) return undefined;
    const body = JSON.parse(text);
    return typeof body?.refreshToken === 'string' ? body.refreshToken : undefined;
  } catch {
    return undefined;
  }
}
