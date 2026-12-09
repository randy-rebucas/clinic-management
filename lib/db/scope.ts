import { and, eq, exists, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { getDb } from './index';
import { patients, patientTenants } from './schema';

/**
 * Tenant scoping for Postgres queries: the replacements for tenantFilter / patientTenantFilter
 * (lib/api/tenant-session.ts) and createTenantQuery (lib/tenant-query.ts).
 *
 * Like the Mongo helpers, they refuse to build a filter without a tenant. A missing tenant is
 * a bug in the caller, never "all tenants".
 */

export class MissingTenantError extends Error {
  constructor() {
    super('Tenant context is required for this query');
    this.name = 'MissingTenantError';
  }
}

function requireTenant(tenantId: string | null | undefined): string {
  if (!tenantId) throw new MissingTenantError();
  return String(tenantId);
}

/** `<table>.tenant_id = tenantId`, ANDed with any extra conditions. */
export function inTenant(tenantColumn: AnyPgColumn, tenantId: string | null | undefined, ...extra: (SQL | undefined)[]): SQL {
  return and(eq(tenantColumn, requireTenant(tenantId)), ...extra)!;
}

/**
 * Patients belong to many clinics (patient_tenants). This is the condition "the patient row is
 * linked to this clinic", for queries on `patients`.
 */
export function patientInTenant(tenantId: string | null | undefined, ...extra: (SQL | undefined)[]): SQL {
  const tid = requireTenant(tenantId);
  const linked = exists(
    getDb()
      .select({ one: patientTenants.patientId })
      .from(patientTenants)
      .where(and(eq(patientTenants.patientId, patients.id), eq(patientTenants.tenantId, tid)))
  );
  return and(linked, ...extra)!;
}
