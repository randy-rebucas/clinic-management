import 'server-only';

import { and, asc, eq, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { patientGuardians, patients, patientTenants } from '@/lib/db/schema';
import { patientInTenant } from '@/lib/db/scope';

/**
 * Family links (Postgres): the guardians on a patient record (`patient_guardians`) and the
 * records of one person (shared `account_id`). Storage for lib/patient-family.ts.
 */

export type GuardianLink = {
  /** The guardian's record id (Mongoose field `patient`). */
  patient: string;
  relationship: string | null;
  source: 'phone' | 'clinic';
  tenantId: string | null;
};

export type FamilyRecord = {
  _id: string;
  firstName: string;
  lastName: string;
  phone: string;
  sex: string;
  dateOfBirth: Date;
  active: boolean;
  accountId: string | null;
  /** In clinic order: [0] is the home clinic. */
  tenantIds: string[];
  /** In the order they were added. */
  guardians: GuardianLink[];
};

/**
 * The outer row in correlated subqueries. Drizzle leaves column names unqualified in a select
 * list, so `${patients.id}` there would bind to the inner table's own `id`.
 */
const outerPatientId = sql.raw('"patients"."id"');

const tenantIdsSql = sql<string[]>`coalesce((select array_agg(pt.tenant_id order by pt.position)
  from ${patientTenants} pt where pt.patient_id = ${outerPatientId}), '{}')`;

const guardiansSql = sql<GuardianLink[]>`coalesce((select jsonb_agg(jsonb_build_object(
    'patient', pg.guardian_patient_id, 'relationship', pg.relationship, 'source', pg.source, 'tenantId', pg.tenant_id)
    order by pg.added_at, pg.id)
  from ${patientGuardians} pg where pg.patient_id = ${outerPatientId}), '[]'::jsonb)`;

const familyColumns = {
  _id: patients.id,
  firstName: patients.firstName,
  lastName: patients.lastName,
  phone: patients.phone,
  sex: patients.sex,
  dateOfBirth: patients.dateOfBirth,
  active: patients.active,
  accountId: patients.accountId,
  tenantIds: tenantIdsSql,
  guardians: guardiansSql,
};

const ids = (values: unknown[]) => [...new Set(values.map(String))].filter(isHexId);

export async function getFamilyRecord(id: string, db: DbOrTx = getDb()): Promise<FamilyRecord | null> {
  if (!isHexId(id)) return null;
  const [row] = await db.select(familyColumns).from(patients).where(eq(patients.id, id));
  return row ?? null;
}

/** Active records in one login group (the person's records at each clinic), the given one included. */
export async function familyGroupRecords(accountId: string, limit: number, db: DbOrTx = getDb()): Promise<FamilyRecord[]> {
  return db
    .select(familyColumns)
    .from(patients)
    .where(and(eq(patients.accountId, accountId), eq(patients.active, true)))
    .orderBy(asc(patients.id))
    .limit(limit);
}

/** Active records, other than `exclude`, that list any of `guardianIds` as a guardian. */
export async function recordsGuardedBy(
  guardianIds: unknown[],
  limit: number,
  tenantId?: string,
  db: DbOrTx = getDb()
): Promise<FamilyRecord[]> {
  const guardians = ids(guardianIds);
  if (!guardians.length) return [];
  const guarded = sql`exists (select 1 from ${patientGuardians} pg where pg.patient_id = ${outerPatientId}
    and pg.guardian_patient_id in ${guardians})`;
  return db
    .select(familyColumns)
    .from(patients)
    .where(
      and(
        guarded,
        notInArray(patients.id, guardians),
        eq(patients.active, true),
        tenantId ? patientInTenant(tenantId) : undefined
      )
    )
    .orderBy(asc(patients.id))
    .limit(limit);
}

/** Active, staff-entered records whose own phone is one of `variants`, other than `exclude`. */
export async function recordsOnPhone(
  variants: string[],
  exclude: unknown[],
  limit: number,
  tenantId?: string,
  db: DbOrTx = getDb()
): Promise<FamilyRecord[]> {
  if (!variants.length) return [];
  const skip = ids(exclude);
  return db
    .select(familyColumns)
    .from(patients)
    .where(
      and(
        inArray(patients.phone, variants),
        skip.length ? notInArray(patients.id, skip) : undefined,
        eq(patients.active, true),
        sql`${patients.selfRegistered} is not true`,
        tenantId ? patientInTenant(tenantId) : undefined
      )
    )
    .orderBy(asc(patients.id))
    .limit(limit);
}

/**
 * Active, staff-entered records with one of these numbers as their own phone or contact phone:
 * the candidates when an eMCR holder claims a record.
 */
export async function claimCandidatesOnPhone(variants: string[], limit: number, db: DbOrTx = getDb()): Promise<FamilyRecord[]> {
  if (!variants.length) return [];
  return db
    .select(familyColumns)
    .from(patients)
    .where(
      and(
        or(inArray(patients.phone, variants), inArray(patients.contactsPhone, variants)),
        eq(patients.active, true),
        sql`${patients.selfRegistered} is not true`
      )
    )
    .orderBy(asc(patients.id))
    .limit(limit);
}

export type GuardianLinkRow = { guardianId: string; relationship: string | null; source: 'phone' | 'clinic'; tenantId: string | null; addedAt: Date };

/** The guardian links on one record, in the order they were added. */
export async function guardianLinksOn(patientId: string, db: DbOrTx = getDb()): Promise<GuardianLinkRow[]> {
  if (!isHexId(patientId)) return [];
  return db
    .select({
      guardianId: patientGuardians.guardianPatientId,
      relationship: patientGuardians.relationship,
      source: patientGuardians.source,
      tenantId: patientGuardians.tenantId,
      addedAt: patientGuardians.addedAt,
    })
    .from(patientGuardians)
    .where(eq(patientGuardians.patientId, patientId))
    .orderBy(asc(patientGuardians.addedAt), asc(patientGuardians.id));
}

/**
 * Records at the clinic (active or not) that list `guardianId` as a guardian, each with that
 * guardian's first link on it.
 */
export async function dependentsAtClinic(guardianId: string, tenantId: string, limit: number, db: DbOrTx = getDb()) {
  if (!isHexId(guardianId)) return [];
  const gid = guardianId.toLowerCase();
  const firstLink = sql`from ${patientGuardians} pg where pg.patient_id = ${outerPatientId} and pg.guardian_patient_id = ${gid}
    order by pg.added_at, pg.id limit 1`;
  return db
    .select({
      _id: patients.id,
      firstName: patients.firstName,
      lastName: patients.lastName,
      patientCode: patients.patientCode,
      dateOfBirth: patients.dateOfBirth,
      relationship: sql<string | null>`(select pg.relationship ${firstLink})`,
      source: sql<'phone' | 'clinic' | null>`(select pg.source ${firstLink})`,
    })
    .from(patients)
    .where(
      and(
        sql`exists (select 1 from ${patientGuardians} pg where pg.patient_id = ${outerPatientId} and pg.guardian_patient_id = ${gid})`,
        patientInTenant(tenantId)
      )
    )
    .orderBy(asc(patients.id))
    .limit(limit);
}

/** Put `members`, and every record already in one of `groups`, into login group `accountId`. */
export async function joinLoginGroup(accountId: string, members: string[], groups: string[], db: DbOrTx = getDb()): Promise<void> {
  const inGroups = groups.length ? inArray(patients.accountId, groups) : undefined;
  await db
    .update(patients)
    .set({ accountId, updatedAt: new Date() })
    .where(or(inArray(patients.id, members), inGroups));
}

/** Add one guardian link to each of `patientIds`. */
export async function addGuardianLinks(
  patientIds: string[],
  link: { guardianId: string; relationship?: string | null; source: 'phone' | 'clinic'; tenantId?: string | null; addedById?: string | null; addedAt: Date },
  db: DbOrTx = getDb()
): Promise<void> {
  if (!patientIds.length) return;
  await db.insert(patientGuardians).values(
    patientIds.map((patientId) => ({
      patientId,
      guardianPatientId: link.guardianId,
      relationship: link.relationship ?? null,
      source: link.source,
      tenantId: link.tenantId ?? null,
      addedById: link.addedById && isHexId(link.addedById) ? link.addedById : null,
      addedAt: link.addedAt,
    }))
  );
}

/**
 * Remove links naming any of `guardianIds` from the records `dependentIds`. With `tenantId`,
 * only on records at that clinic, and only links of that clinic or of none. Returns how many
 * records lost a link.
 */
export async function removeGuardianLinks(
  dependentIds: unknown[],
  guardianIds: unknown[],
  tenantId?: string,
  db: DbOrTx = getDb()
): Promise<number> {
  const dependents = ids(dependentIds);
  const guardians = ids(guardianIds);
  if (!dependents.length || !guardians.length) return 0;
  const conditions: SQL[] = [inArray(patientGuardians.patientId, dependents), inArray(patientGuardians.guardianPatientId, guardians)];
  if (tenantId) {
    conditions.push(
      sql`exists (select 1 from ${patientTenants} pt where pt.patient_id = ${sql.raw('"patient_guardians"."patient_id"')}
        and pt.tenant_id = ${tenantId})`,
      or(eq(patientGuardians.tenantId, tenantId), isNull(patientGuardians.tenantId))!
    );
  }
  const removed = await db.delete(patientGuardians).where(and(...conditions)).returning({ patientId: patientGuardians.patientId });
  return new Set(removed.map((r) => r.patientId)).size;
}

/** Staff link: replace any link from `guardianId` on `dependentId` with a clinic link. */
export async function setClinicGuardian(
  input: { dependentId: string; guardianId: string; tenantId: string; relationship?: string | null; addedById?: string | null },
  db: DbOrTx = getDb()
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(patientGuardians)
      .where(and(eq(patientGuardians.patientId, input.dependentId), eq(patientGuardians.guardianPatientId, input.guardianId)));
    await addGuardianLinks(
      [input.dependentId],
      { guardianId: input.guardianId, relationship: input.relationship, source: 'clinic', tenantId: input.tenantId, addedById: input.addedById, addedAt: new Date() },
      tx
    );
  });
}

/** The active records among `guardianIds`, with their login groups' other active records. */
export async function guardianSignInRecordIds(guardianIds: unknown[], limit: number, db: DbOrTx = getDb()): Promise<string[]> {
  const wanted = ids(guardianIds);
  if (!wanted.length) return [];
  const direct = await db
    .select({ id: patients.id, accountId: patients.accountId })
    .from(patients)
    .where(and(inArray(patients.id, wanted), eq(patients.active, true)));
  const groups = ids(direct.map((g) => g.accountId).filter(Boolean));
  const linked = groups.length
    ? await db
        .select({ id: patients.id })
        .from(patients)
        .where(and(inArray(patients.accountId, groups), eq(patients.active, true)))
        .limit(limit)
    : [];
  return [...new Set([...direct.map((g) => g.id), ...linked.map((r) => r.id)])];
}

/** Active records among `recordIds`, optionally only those at `tenantId`. */
export async function activeFamilyRecords(recordIds: unknown[], tenantId?: string, db: DbOrTx = getDb()): Promise<FamilyRecord[]> {
  const wanted = ids(recordIds);
  if (!wanted.length) return [];
  return db
    .select(familyColumns)
    .from(patients)
    .where(and(inArray(patients.id, wanted), eq(patients.active, true), tenantId ? patientInTenant(tenantId) : undefined))
    .orderBy(asc(patients.id));
}

/** Whether any of `recordIds` lists a guardian. */
export async function anyGuardianLinks(recordIds: unknown[], db: DbOrTx = getDb()): Promise<boolean> {
  const wanted = ids(recordIds);
  if (!wanted.length) return false;
  const [row] = await db.select({ id: patientGuardians.id }).from(patientGuardians).where(inArray(patientGuardians.patientId, wanted)).limit(1);
  return !!row;
}
