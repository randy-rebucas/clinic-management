import { isNull, lt, or, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';

/**
 * How long a send claim holds. A run that died mid-send leaves a claim that the next run may
 * take over after this.
 */
export const CLAIM_TTL_MS = 15 * 60 * 1000;

/** "Nobody holds a fresh claim": the claim column is empty or older than the TTL. */
export function claimFree(claimColumn: PgColumn, now: Date = new Date()): SQL {
  return or(isNull(claimColumn), lt(claimColumn, new Date(now.getTime() - CLAIM_TTL_MS)))!;
}
