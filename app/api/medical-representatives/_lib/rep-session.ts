import 'server-only';
import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { isHexId } from '@/lib/db/ids';
import type { RepOwner } from '@/lib/data/rep-common';
import { verifySession, verifySessionToken, type SessionPayload } from '@/app/lib/dal';
import { refuseAccess } from '@/app/lib/auth-helpers';

export type RepSession = {
  session: SessionPayload;
  /** Whose rep-owned records (products, visits, deliveries, support requests) this session reads. */
  owner: RepOwner;
  /** True when the caller authenticated with `Authorization: Bearer` (the mobile app). */
  viaBearer: boolean;
};

async function bearerToken(): Promise<string | null> {
  try {
    const authHeader = (await headers()).get('authorization') ?? '';
    if (!authHeader.startsWith('Bearer ')) return null;
    return authHeader.slice(7).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Authenticate a medical-representative session, from the mobile app's Bearer token or the
 * `session` cookie. Both are the same staff session JWT and are checked against the database
 * (active user, current sessionVersion). Reps are not tied to one clinic (their session
 * normally carries no tenantId), so every rep-owned record is scoped to the rep's own user id,
 * plus the tenant when the session has one.
 */
export async function requireRepSession(): Promise<RepSession | NextResponse> {
  const token = await bearerToken();
  const session = token ? await verifySessionToken(token) : await verifySession();
  if (!session) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  if (session.role !== 'medical-representative') {
    return refuseAccess(session, 'Forbidden', 'medical-representative-api');
  }
  if (!isHexId(session.userId)) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  const owner: RepOwner = {
    userId: session.userId.toLowerCase(),
    tenantId: isHexId(session.tenantId) ? session.tenantId.toLowerCase() : null,
  };
  return { session, owner, viaBearer: token !== null };
}

export function isRepSessionError(value: RepSession | NextResponse): value is NextResponse {
  return value instanceof NextResponse;
}

/** The rep's ownership as plain ids. */
export function repOwner(rep: RepSession): RepOwner {
  return rep.owner;
}

/** Fields never returned to the rep from their own MedicalRepresentative profile. */
export const REP_PRIVATE_FIELDS =
  '-internalNotes -paymentStatus -paymentDate -paymentAmount -paymentMethod -paymentReference -password -subscription.paymentHistory -activationCheckoutId -activationTokenHash -activationTokenExpiresAt';

/** A profile (lean document, lib/data/reps repDoc) as the rep may see it: REP_PRIVATE_FIELDS removed. */
export function repOwnProfile(doc: Record<string, any>): Record<string, unknown> {
  const result: Record<string, any> = { ...doc, ...(doc.subscription ? { subscription: { ...doc.subscription } } : {}) };
  for (const field of REP_PRIVATE_FIELDS.split(' ')) {
    const path = field.slice(1).split('.');
    let target: any = result;
    for (const key of path.slice(0, -1)) target = target?.[key];
    if (target && typeof target === 'object') delete target[path[path.length - 1]];
  }
  return result;
}
