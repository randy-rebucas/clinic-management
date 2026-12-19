import 'server-only';

import { and, inArray, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * Shared pieces of the patient app's reads (app/api/patients/me/*, Postgres). A patient session
 * reads across every linked record of one person (one per clinic), limited to the clinics in the
 * session's scope. The per-resource reads live in lib/data/patient-app-*.ts.
 */

/** What a patient session may read: these records, at these clinics (`null`: any clinic). */
export type RecordScope = {
  patientIds: string[];
  /** `null`: unrestricted (a legacy record with no clinic list); `[]`: no clinic, match nothing. */
  tenantIds: string[] | null;
};

const lowerAll = (ids: string[]) => ids.map((id) => id.toLowerCase());

/**
 * `<patient column> in patientIds and <tenant column> in tenantIds`, the Postgres form of
 * `{ patient: { $in: patientIds }, tenantId: { $in: scope } }`. An empty list matches nothing.
 */
export function inScope(patientColumn: AnyPgColumn, tenantColumn: AnyPgColumn, scope: RecordScope): SQL {
  if (!scope.patientIds.length || (scope.tenantIds && !scope.tenantIds.length)) return sql`false`;
  return and(
    inArray(patientColumn, lowerAll(scope.patientIds)),
    scope.tenantIds ? inArray(tenantColumn, lowerAll(scope.tenantIds)) : undefined
  )!;
}

/**
 * A Mongoose-style whitelist select (`'a b.c'`) applied to a lean doc: top-level paths copy the
 * value; `parent.child` keeps only listed children of an object, or of each object in an array.
 * `_id` is always kept, as Mongoose did.
 */
export function selectPaths<T extends Record<string, any>>(doc: T, paths: string | readonly string[]): Record<string, any> {
  const list = typeof paths === 'string' ? paths.split(/\s+/).filter(Boolean) : paths;
  const children = new Map<string, string[]>();
  const whole = new Set<string>(['_id']);
  for (const path of list) {
    const dot = path.indexOf('.');
    if (dot < 0) whole.add(path);
    else children.set(path.slice(0, dot), [...(children.get(path.slice(0, dot)) ?? []), path.slice(dot + 1)]);
  }
  const out: Record<string, any> = {};
  for (const key of whole) if (doc[key] !== undefined) out[key] = doc[key];
  for (const [key, subs] of children) {
    if (whole.has(key)) continue;
    const value = doc[key];
    if (value === undefined || value === null) continue;
    // A projection on a child path leaves the child's own `_id` out unless it is listed.
    const pick = (item: any) => {
      if (!item || typeof item !== 'object' || item instanceof Date) return item;
      const picked = selectPaths(item, subs);
      if (!subs.includes('_id')) delete picked._id;
      return picked;
    };
    out[key] = Array.isArray(value) ? value.map(pick) : pick(value);
  }
  return out;
}
