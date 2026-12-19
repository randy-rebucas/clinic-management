import 'server-only';

import { and, asc, desc, eq, gt, inArray, isNotNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { patients, patientTenants } from '@/lib/db/schema';
import { patientInTenant } from '@/lib/db/scope';

/**
 * Patient sign-in (Postgres): finding the record a phone code, email + password or login QR
 * opens, the password and login QR on the record, the session version and the list of signed-out
 * tokens. Replaces the models/Patient calls of app/api/patients/auth/shared.ts, the patient half of
 * app/lib/dal.ts and the credential routes.
 *
 * Phone numbers are not stored normalized: callers pass every spelling (phoneVariants).
 */

/** What sign-in needs of a record: the token subject and what decides the session's scope. */
export type SignInPatient = {
  _id: string;
  patientCode: string | null;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string;
  dateOfBirth: Date;
  active: boolean;
  sessionVersion: number;
  accountId: string | null;
  selfRegistered: boolean | null;
  /** In clinic order: [0] is the home clinic. */
  tenantIds: string[];
};

// "patients"."id" spelled out: Drizzle leaves select-list columns unqualified, so it could bind inside.
const tenantIdsSql = sql<string[]>`coalesce((select array_agg(pt.tenant_id order by pt.position)
  from ${patientTenants} pt where pt.patient_id = ${sql.raw('"patients"."id"')}), '{}')`;

const signInColumns = {
  _id: patients.id,
  patientCode: patients.patientCode,
  firstName: patients.firstName,
  lastName: patients.lastName,
  email: patients.email,
  phone: patients.phone,
  dateOfBirth: patients.dateOfBirth,
  active: patients.active,
  sessionVersion: patients.sessionVersion,
  accountId: patients.accountId,
  selfRegistered: patients.selfRegistered,
  tenantIds: tenantIdsSql,
};

/** Linked to this clinic, when one is given. */
const atClinic = (tenantId?: string | null): SQL | undefined => (tenantId ? patientInTenant(tenantId) : undefined);

// ── Finding the record ───────────────────────────────────────────────────────────────────

export async function getSignInPatient(id: string, db: DbOrTx = getDb()): Promise<SignInPatient | null> {
  const [row] = await db.select(signInColumns).from(patients).where(eq(patients.id, id));
  return row ?? null;
}

/** The record with its password hash (credential changes check the current one). */
export async function getSignInPatientWithPassword(
  id: string,
  db: DbOrTx = getDb()
): Promise<(SignInPatient & { password: string | null }) | null> {
  const [row] = await db.select({ ...signInColumns, password: patients.password }).from(patients).where(eq(patients.id, id));
  return row ?? null;
}

/**
 * The active record whose own phone this is. A record the clinic made comes before a
 * self-registered one (anyone can book with someone else's number), then the newest.
 */
export async function findOwnPhonePatient(variants: string[], tenantId?: string | null, db: DbOrTx = getDb()) {
  const [row] = await db
    .select(signInColumns)
    .from(patients)
    .where(and(inArray(patients.phone, variants), eq(patients.active, true), atClinic(tenantId)))
    .orderBy(sql`${patients.selfRegistered} is true`, desc(patients.updatedAt))
    .limit(1);
  return row ?? null;
}

/** The newest active record born after `bornAfter` that has this number as its phone or contact number. */
export async function findMinorByPhone(variants: string[], bornAfter: Date, tenantId?: string | null, db: DbOrTx = getDb()) {
  const [row] = await db
    .select(signInColumns)
    .from(patients)
    .where(and(onPhone(variants), eq(patients.active, true), gt(patients.dateOfBirth, bornAfter), atClinic(tenantId)))
    .orderBy(desc(patients.updatedAt))
    .limit(1);
  return row ?? null;
}

/** This record, if it is active, carries this number (own or contact) and, with a clinic, belongs to it. */
export async function findActivePatientOnPhone(id: string, variants: string[], tenantId?: string | null, db: DbOrTx = getDb()) {
  const [row] = await db
    .select(signInColumns)
    .from(patients)
    .where(and(eq(patients.id, id), onPhone(variants), eq(patients.active, true), atClinic(tenantId)));
  return row ?? null;
}

/** Active records with this number as their phone or contact number, newest first. */
export async function activePatientsOnPhone(variants: string[], limit: number, tenantId?: string | null, db: DbOrTx = getDb()) {
  return db
    .select(signInColumns)
    .from(patients)
    .where(and(onPhone(variants), eq(patients.active, true), atClinic(tenantId)))
    .orderBy(desc(patients.updatedAt))
    .limit(limit);
}

const onPhone = (variants: string[]) => or(inArray(patients.phone, variants), inArray(patients.contactsPhone, variants));

/** Whether the clinic has this patient, whether they're active, and their app sign-in email and password. */
export async function clinicPatientCredentials(tenantId: string, id: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({ active: patients.active, email: patients.email, hasPassword: sql<boolean>`coalesce(${patients.password}, '') <> ''` })
    .from(patients)
    .where(patientInTenant(tenantId, eq(patients.id, id)));
  return row ?? null;
}

// ── Passwords ────────────────────────────────────────────────────────────────────────────

const hasPassword = sql`coalesce(${patients.password}, '') <> ''`;

/**
 * Records that sign in with this email and a password (one email can sit on several records:
 * families share one, a person has a record at each clinic). Active first, then newest.
 */
export async function passwordCandidates(email: string, limit: number, tenantId?: string | null, db: DbOrTx = getDb()) {
  return db
    .select({ ...signInColumns, password: patients.password, passwordTenantId: patients.passwordTenantId })
    .from(patients)
    .where(and(eq(patients.email, email), hasPassword, atClinic(tenantId)))
    .orderBy(desc(patients.active), desc(patients.updatedAt))
    .limit(limit);
}

/** True when another record already signs in with this email (has it and a password). */
export async function emailUsedForLoginByOther(email: string, patientId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db
    .select({ id: patients.id })
    .from(patients)
    .where(and(eq(patients.email, email), ne(patients.id, patientId), hasPassword))
    .limit(1);
  return !!row;
}

/**
 * Store a new password hash (and sign-in email, when given). `passwordTenantId`: the clinic whose
 * staff set it (sessions from it see only that clinic), null to clear that tie (the patient
 * proved their phone), or 'keep'.
 */
export async function setPatientPassword(
  id: string,
  values: { hash: string; email?: string; passwordTenantId: string | null | 'keep' },
  db: DbOrTx = getDb()
): Promise<void> {
  await db
    .update(patients)
    .set({
      password: values.hash,
      ...(values.email ? { email: values.email } : {}),
      ...(values.passwordTenantId !== 'keep' ? { passwordTenantId: values.passwordTenantId } : {}),
    })
    .where(eq(patients.id, id));
}

/**
 * Replace the password on those of `ids` that have one (records without stay without). With
 * `onlyTenant`, only passwords tied to that clinic; `clearTenant` drops the clinic tie.
 */
export async function replacePatientPasswords(
  ids: string[],
  hash: string,
  options: { onlyTenant?: string | null; clearTenant: boolean },
  db: DbOrTx = getDb()
): Promise<void> {
  if (!ids.length) return;
  await db
    .update(patients)
    .set({ password: hash, ...(options.clearTenant ? { passwordTenantId: null } : {}) })
    .where(
      and(
        inArray(patients.id, ids),
        isNotNull(patients.password),
        options.onlyTenant ? eq(patients.passwordTenantId, options.onlyTenant) : undefined
      )
    );
}

// ── Login QR ─────────────────────────────────────────────────────────────────────────────

/** Store a login QR's hash; it replaces the previous one. `tenantId` scopes its sessions to one clinic. */
export async function setPatientLoginQr(
  id: string,
  values: { hash: string; expiresAt: Date; tenantId: string | null },
  db: DbOrTx = getDb()
): Promise<void> {
  await db
    .update(patients)
    .set({ loginQrTokenHash: values.hash, loginQrTokenExpiry: values.expiresAt, loginQrTenantId: values.tenantId })
    .where(eq(patients.id, id));
}

export async function clearPatientLoginQr(id: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(patients)
    .set({ loginQrTokenHash: null, loginQrTokenExpiry: null, loginQrTenantId: null })
    .where(eq(patients.id, id));
}

/**
 * Spend a login QR: one statement finds the active record with this live hash and clears it, so
 * two scans can't both sign in. Returns the record and the clinic the QR was scoped to.
 */
export async function redeemPatientLoginQrHash(
  hash: string,
  db: DbOrTx = getDb()
): Promise<{ patient: SignInPatient; tid: string | null } | null> {
  const rows = await db.execute<{ id: string; tid: string | null }>(sql`
    with spent as (
      select ${patients.id} as id, ${patients.loginQrTenantId} as tid from ${patients}
      where ${patients.loginQrTokenHash} = ${hash} and ${patients.loginQrTokenExpiry} > now() and ${patients.active}
      for update
    )
    update ${patients} set login_qr_token_hash = null, login_qr_token_expiry = null, login_qr_tenant_id = null
    from spent where ${patients.id} = spent.id
    returning spent.id, spent.tid`);
  const spent = rows[0];
  if (!spent) return null;
  const patient = await getSignInPatient(spent.id, db);
  return patient ? { patient, tid: spent.tid } : null;
}

// ── Sessions ─────────────────────────────────────────────────────────────────────────────

/** What a request's patient token is checked against. Null when the record is gone. */
export async function patientSessionState(
  id: string,
  db: DbOrTx = getDb()
): Promise<{ active: boolean; sessionVersion: number; revoked: string[] } | null> {
  const [row] = await db
    .select({ active: patients.active, sessionVersion: patients.sessionVersion, revoked: patients.revokedSessions })
    .from(patients)
    .where(eq(patients.id, id));
  if (!row) return null;
  return { active: row.active, sessionVersion: row.sessionVersion, revoked: (row.revoked ?? []).map((r) => r.jti) };
}

/** End every token issued so far (password change, "sign out everywhere"). Returns the new version, 0 when there is no record. */
export async function bumpPatientSessionVersion(id: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .update(patients)
    .set({ sessionVersion: sql`${patients.sessionVersion} + 1` })
    .where(eq(patients.id, id))
    .returning({ sessionVersion: patients.sessionVersion });
  return row?.sessionVersion ?? 0;
}

/** Sign out one token (by jti) until it would have expired; entries already past expiry are dropped. */
export async function addRevokedPatientToken(id: string, jti: string, exp: Date, db: DbOrTx = getDb()): Promise<void> {
  await db.execute(sql`
    update ${patients} set revoked_sessions = coalesce(
      (select jsonb_agg(e) from jsonb_array_elements(coalesce(${patients.revokedSessions}, '[]'::jsonb)) e
       where (e->>'exp')::timestamptz >= now()), '[]'::jsonb)
      || jsonb_build_array(jsonb_build_object('jti', ${jti}::text, 'exp', ${exp.toISOString()}::text))
    where ${patients.id} = ${id}`);
}

// ── Records of one person ────────────────────────────────────────────────────────────────

/**
 * Candidates for cross-clinic linking: other active, clinic-confirmed records whose own phone is
 * this number (app/api/patients/me/_lib/linked-records.ts decides who is the same person).
 */
export async function linkCandidates(selfId: string, variants: string[], limit: number, db: DbOrTx = getDb()) {
  return db
    .select({
      _id: patients.id,
      firstName: patients.firstName,
      lastName: patients.lastName,
      dateOfBirth: patients.dateOfBirth,
      accountId: patients.accountId,
    })
    .from(patients)
    .where(
      and(
        ne(patients.id, selfId),
        inArray(patients.phone, variants),
        eq(patients.active, true),
        sql`${patients.selfRegistered} is not true`
      )
    )
    .orderBy(asc(patients.id))
    .limit(limit);
}

/** Put these records, and every record already in one of these groups, in group `accountId`. */
export async function setLoginGroup(accountId: string, members: string[], groups: string[], db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(patients)
    .set({ accountId })
    .where(groups.length ? or(inArray(patients.id, members), inArray(patients.accountId, groups)) : inArray(patients.id, members));
}

/** The other active records in this login group (a patient session reads across them). */
export async function loginGroupRecords(accountId: string, selfId: string, limit: number, db: DbOrTx = getDb()) {
  return db
    .select({ _id: patients.id, tenantIds: tenantIdsSql })
    .from(patients)
    .where(and(eq(patients.accountId, accountId), ne(patients.id, selfId), eq(patients.active, true), isNotNull(patients.accountId)))
    .limit(limit);
}
