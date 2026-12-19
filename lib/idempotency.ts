import { NextRequest, NextResponse } from 'next/server';
import {
  claimIdempotencyKey,
  finishIdempotencyKey,
  readIdempotencyKey,
  releaseIdempotencyKey,
  takeOverIdempotencyKey,
} from '@/lib/data/developer';

/** A replay is only useful while the app may still be retrying. */
const KEEP_MS = 24 * 60 * 60 * 1000;
/** A claim this old with no answer is from a request that died: the next try takes it over. */
const ABANDONED_MS = 60 * 1000;
const KEY_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;

/**
 * Run a create handler at most once per `Idempotency-Key` header (per user and scope). The first
 * successful (2xx) answer is stored and returned again for the same key; a failed answer frees the
 * key, so fixing the input and retrying works. A request without the header (older apps) just runs.
 * A second try while the first is still running gets 409 REQUEST_IN_PROGRESS.
 */
export async function withIdempotency(
  request: NextRequest,
  userId: string | { toString(): string },
  scope: string,
  handler: () => Promise<NextResponse>
): Promise<NextResponse> {
  const key = request.headers.get('idempotency-key')?.trim();
  if (!key || !KEY_PATTERN.test(key)) return handler();

  const filter = { userId: String(userId).toLowerCase(), scope, key };
  const now = Date.now();
  if (!(await claimIdempotencyKey(filter, new Date(now), new Date(now + KEEP_MS)))) {
    const existing = await readIdempotencyKey(filter);
    if (existing?.state === 'done') {
      return NextResponse.json(existing.response ?? { success: true }, {
        status: existing.statusCode ?? 200,
        headers: { 'Idempotent-Replay': 'true' },
      });
    }
    // Still running, unless the claim was abandoned: then take it over (one taker wins).
    const takenOver = existing ? await takeOverIdempotencyKey(filter, new Date(now - ABANDONED_MS), new Date(now)) : false;
    if (!takenOver) {
      return NextResponse.json(
        { success: false, error: 'This request is still being saved. Try again in a moment.', code: 'REQUEST_IN_PROGRESS' },
        { status: 409 }
      );
    }
  }

  let response: NextResponse;
  try {
    response = await handler();
  } catch (error) {
    await releaseIdempotencyKey(filter).catch(() => {});
    throw error;
  }

  if (response.status >= 200 && response.status < 300) {
    let body: unknown = null;
    try {
      body = await response.clone().json();
    } catch {
      body = null;
    }
    await finishIdempotencyKey(filter, response.status, body).catch(() => {});
  } else {
    await releaseIdempotencyKey(filter).catch(() => {});
  }
  return response;
}
