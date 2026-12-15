import 'server-only';

import { and, eq, exists, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { getDb } from '@/lib/db';
import { medicalRepresentatives, repTenants } from '@/lib/db/schema';

/**
 * Shared pieces of the rep app's data layer (Postgres). Reps are not tied to one clinic: their
 * session normally carries no tenant, so rep-owned records (products, visits, deliveries,
 * support requests) are scoped to the rep's user id, plus the tenant when the session has one.
 */

export type RepOwner = { userId: string; tenantId: string | null };

/** `<user column> = owner.userId [and <tenant column> = owner.tenantId]`: the old `rep.ownerFilter`. */
export function ownedBy(userColumn: AnyPgColumn, tenantColumn: AnyPgColumn, owner: RepOwner): SQL {
  return and(eq(userColumn, owner.userId), owner.tenantId ? eq(tenantColumn, owner.tenantId) : undefined)!;
}

/**
 * The rep's own MedicalRepresentative profile: `{ userId, tenantIds: tenantId }` (the clinic
 * link only checked when the session carries a tenant).
 */
export function repProfileWhere(owner: RepOwner): SQL {
  return and(
    eq(medicalRepresentatives.userId, owner.userId),
    owner.tenantId
      ? exists(
          getDb()
            .select({ one: sql`1` })
            .from(repTenants)
            .where(and(eq(repTenants.repId, sql.raw('"medical_representatives"."id"')), eq(repTenants.tenantId, owner.tenantId)))
        )
      : undefined
  )!;
}
