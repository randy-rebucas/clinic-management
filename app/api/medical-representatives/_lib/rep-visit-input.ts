import 'server-only';
import { NextResponse } from 'next/server';
import { isHexId } from '@/lib/db/ids';
import { countOwnActiveProducts, repProfileForVisits, type RepProfileForVisits } from '@/lib/data/rep-field';
import { getClinicForReps, repMayBook } from '@/lib/rep-visits';
import type { RepSession } from './rep-session';

export type { RepProfileForVisits };

/** Most products one visit can carry. */
export const MAX_VISIT_PRODUCTS = 10;

export async function loadRepProfileForVisits(rep: RepSession): Promise<RepProfileForVisits | null> {
  return repProfileForVisits(rep.owner);
}

export const repDisplayName = (p: RepProfileForVisits) => `${p.firstName} ${p.lastName}`.trim();

export function visitError(status: number, error: string, code?: string) {
  return NextResponse.json({ success: false, error, ...(code ? { code } : {}) }, { status });
}

/**
 * `productIds` from a request body: up to MAX_VISIT_PRODUCTS of the rep's own active products.
 * Ids already on the visit (`existing`) may stay even if the product has since gone inactive, so
 * an edit doesn't fail on something the rep didn't touch.
 * Undefined when the body leaves it out; a NextResponse when it is invalid.
 */
export async function resolveVisitProducts(
  rep: RepSession,
  raw: unknown,
  existing: unknown[] = []
): Promise<string[] | undefined | NextResponse> {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_VISIT_PRODUCTS || raw.some((id) => !isHexId(id))) {
    return visitError(400, `productIds must be a list of up to ${MAX_VISIT_PRODUCTS} product ids.`);
  }
  const ids = [...new Set((raw as string[]).map((id) => id.toLowerCase()))];
  if (!ids.length) return [];
  const kept = new Set(existing.map((id) => String(id).toLowerCase()));
  const added = ids.filter((id) => !kept.has(String(id)));
  const owned = added.length ? await countOwnActiveProducts(rep.owner, added) : 0;
  if (owned !== added.length) return visitError(400, 'Only your own active products can be added to a visit.', 'INVALID_PRODUCTS');
  return ids;
}

export type LinkedClinic = { id: string; name: string; location: string };

/**
 * `linkedClinicId` on an own log entry: a clinic in the rep's directory (one they could book),
 * whose name and location then replace the typed ones. Undefined when the body leaves it out or
 * sends back the entry's current link (`existing`, kept even if the rep has since left that
 * clinic), null to unlink, a NextResponse (404) for a clinic the rep can't reach.
 */
export async function resolveLinkedClinic(
  rep: RepSession,
  raw: unknown,
  existing?: unknown
): Promise<LinkedClinic | null | undefined | NextResponse> {
  if (raw === undefined) return undefined;
  if (existing && typeof raw === 'string' && raw.toLowerCase() === String(existing).toLowerCase()) return undefined;
  if (raw === null || raw === '') return null;
  if (!isHexId(raw)) return visitError(404, 'Clinic not found');
  const [profile, clinic] = await Promise.all([loadRepProfileForVisits(rep), getClinicForReps(raw)]);
  if (!profile || !clinic || !repMayBook(clinic, profile.tenantIds).allowed) return visitError(404, 'Clinic not found');
  return { id: clinic.id, name: clinic.name, location: clinic.location };
}
