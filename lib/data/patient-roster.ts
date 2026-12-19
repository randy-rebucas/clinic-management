import 'server-only';

import { and, desc, eq, gte, ilike, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { likeText } from '@/lib/db/search';
import { patientInTenant } from '@/lib/db/scope';
import { patientPreExistingConditions, patients, patientTenants } from '@/lib/db/schema';

/**
 * Clinic-wide reads over the patient roster (Postgres): the insights panel, the demographics
 * report, the duplicate check at registration, and the public REST API's patient reads.
 * Counts and groups only leave here, except for the duplicate check and the API rows.
 */

/** `patients` joined to this clinic's links: every patient of the clinic, once. */
function clinicRoster(tenantId: string) {
  return eq(patientTenants.tenantId, tenantId);
}
const rosterJoin = eq(patientTenants.patientId, patients.id);

const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

/**
 * Patients born in each window [boundaries[i], boundaries[i+1]), as Mongo's $bucket counted
 * them. Births outside every window (before the first boundary, on or after the last) aren't
 * counted.
 */
async function bornInWindows(tenantId: string, boundaries: Date[], db: DbOrTx): Promise<number[]> {
  if (boundaries.length < 2) return [];
  const cols: Record<string, SQL<number>> = {};
  for (let i = 0; i < boundaries.length - 1; i++) {
    cols[`w${i}`] = sql<number>`(count(*) filter (where ${patients.dateOfBirth} >= ${ts(boundaries[i])} and ${patients.dateOfBirth} < ${ts(boundaries[i + 1])}))::int`;
  }
  const [row] = await db.select(cols).from(patients).innerJoin(patientTenants, rosterJoin).where(clinicRoster(tenantId));
  return boundaries.slice(0, -1).map((_, i) => Number(row?.[`w${i}`] ?? 0));
}

async function sexCounts(tenantId: string, db: DbOrTx): Promise<{ sex: string; n: number }[]> {
  return db
    .select({ sex: patients.sex, n: sql<number>`count(*)::int` })
    .from(patients)
    .innerJoin(patientTenants, rosterJoin)
    .where(clinicRoster(tenantId))
    .groupBy(patients.sex);
}

/** Registrations per clinic-local period ('YYYY-MM' or 'YYYY-MM-DD') created in [from, to]. */
async function registrationsBy(
  tenantId: string,
  format: 'YYYY-MM' | 'YYYY-MM-DD',
  tz: string,
  from: Date,
  to: Date | null,
  db: DbOrTx
): Promise<{ key: string; n: number }[]> {
  return db
    .select({
      key: sql<string>`to_char(${patients.createdAt} at time zone ${tz}, ${format})`,
      n: sql<number>`count(*)::int`,
    })
    .from(patients)
    .innerJoin(patientTenants, rosterJoin)
    .where(
      and(
        clinicRoster(tenantId),
        gte(patients.createdAt, from),
        to ? sql`${patients.createdAt} <= ${ts(to)}` : undefined
      )
    )
    .groupBy(sql`1`);
}

export type PatientInsightsRaw = {
  total: number;
  active: number;
  months: { key: string; n: number }[];
  /** Per age window, see bornInWindows. */
  ageWindows: number[];
  sex: { sex: string; n: number }[];
  tags: { tag: string; n: number }[];
};

/** The patients page's insights panel. `firstMonth` starts the 12 clinic-local months. */
export async function patientInsights(
  tenantId: string,
  opts: { tz: string; firstMonth: Date; ageBoundaries: Date[] },
  db: DbOrTx = getDb()
): Promise<PatientInsightsRaw> {
  const [[counts], months, ageWindows, sex, tags] = await Promise.all([
    db
      .select({
        total: sql<number>`count(*)::int`,
        active: sql<number>`(count(*) filter (where ${patients.active}))::int`,
      })
      .from(patients)
      .innerJoin(patientTenants, rosterJoin)
      .where(clinicRoster(tenantId)),
    registrationsBy(tenantId, 'YYYY-MM', opts.tz, opts.firstMonth, null, db),
    bornInWindows(tenantId, opts.ageBoundaries, db),
    sexCounts(tenantId, db),
    // A tag repeated on one record counts twice, as $unwind did. Ties by byte order, as Mongo sorted.
    db.execute<{ tag: string; n: number }>(sql`
      select t.tag, count(*)::int as n
      from ${patientTenants} pt
      join ${patients} p on p.id = pt.patient_id
      cross join lateral unnest(p.tags) as t(tag)
      where pt.tenant_id = ${tenantId}
      group by t.tag
      order by n desc, t.tag collate "C"
      limit 30`),
  ]);
  return { total: counts?.total ?? 0, active: counts?.active ?? 0, months, ageWindows, sex, tags: [...tags] };
}

export type DemographicsRaw = {
  total: number;
  withConditions: number;
  withAllergies: number;
  withPhilHealth: number;
  senior: number;
  pwd: number;
  member: number;
  days: { key: string; n: number }[];
  ageWindows: number[];
  sex: { sex: string; n: number }[];
  cities: { city: string; n: number }[];
};

const eligible = (key: 'senior' | 'pwd' | 'membership') =>
  sql`(${patients.discountEligibility} #> ${sql.param([key, 'eligible'])}::text[]) = 'true'::jsonb`;

/**
 * The demographics report: registrations in [start, end] per clinic-local day, and as of now
 * the roster's ages, sex, home cities, what is on file and discount eligibility. A senior is
 * flagged as one or born on or before `seniorBornBy` (60 years ago).
 */
export async function demographicsReport(
  tenantId: string,
  opts: { tz: string; start: Date; end: Date; ageBoundaries: Date[]; seniorBornBy: Date },
  db: DbOrTx = getDb()
): Promise<DemographicsRaw> {
  const hasConditions = sql`exists (select 1 from ${patientPreExistingConditions} c where c.patient_id = ${sql.raw('"patients"."id"')})`;
  const hasAllergies = sql`(jsonb_typeof(${patients.allergies}) = 'array' and jsonb_array_length(${patients.allergies}) > 0)`;
  const [[totals], days, ageWindows, sex, cities] = await Promise.all([
    db
      .select({
        total: sql<number>`count(*)::int`,
        withConditions: sql<number>`(count(*) filter (where ${hasConditions}))::int`,
        withAllergies: sql<number>`(count(*) filter (where ${hasAllergies}))::int`,
        withPhilHealth: sql<number>`(count(*) filter (where coalesce(${patients.identifiersPhilHealth}, '') <> ''))::int`,
        senior: sql<number>`(count(*) filter (where ${eligible('senior')} or ${patients.dateOfBirth} <= ${ts(opts.seniorBornBy)}))::int`,
        pwd: sql<number>`(count(*) filter (where ${eligible('pwd')}))::int`,
        member: sql<number>`(count(*) filter (where ${eligible('membership')}))::int`,
      })
      .from(patients)
      .innerJoin(patientTenants, rosterJoin)
      .where(clinicRoster(tenantId)),
    registrationsBy(tenantId, 'YYYY-MM-DD', opts.tz, opts.start, opts.end, db),
    bornInWindows(tenantId, opts.ageBoundaries, db),
    sexCounts(tenantId, db),
    db
      .select({ city: sql<string>`btrim(${patients.addressCity})`, n: sql<number>`count(*)::int` })
      .from(patients)
      .innerJoin(patientTenants, rosterJoin)
      .where(and(clinicRoster(tenantId), ne(patients.addressCity, '')))
      .groupBy(sql`1`)
      .orderBy(sql`2 desc`, sql`btrim(${patients.addressCity}) collate "C"`)
      .limit(8),
  ]);
  return {
    total: totals?.total ?? 0,
    withConditions: totals?.withConditions ?? 0,
    withAllergies: totals?.withAllergies ?? 0,
    withPhilHealth: totals?.withPhilHealth ?? 0,
    senior: totals?.senior ?? 0,
    pwd: totals?.pwd ?? 0,
    member: totals?.member ?? 0,
    days,
    ageWindows,
    sex,
    cities,
  };
}

// ── Duplicate check ──────────────────────────────────────────────────────────────────────

export type DuplicateCandidate = {
  _id: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  suffix: string | null;
  patientCode: string | null;
  dateOfBirth: Date;
  phone: string;
};

/**
 * Patients of this clinic who may be the person being registered: same first and last name,
 * same last name and birth day [dayStart, +24h), or a phone ending in these digits whatever
 * the separators. Names compare case-insensitively. Most recently updated first, at most 5.
 */
export async function possibleDuplicatePatients(
  tenantId: string,
  q: { firstName?: string; lastName?: string; dayStart?: Date | null; phoneDigits?: string | null; excludeId?: string },
  db: DbOrTx = getDb()
): Promise<DuplicateCandidate[]> {
  const same = (col: AnyPgColumn, value: string) => sql`lower(${col}) = lower(${value})`;
  const any: SQL[] = [];
  if (q.firstName && q.lastName) any.push(and(same(patients.firstName, q.firstName), same(patients.lastName, q.lastName))!);
  if (q.lastName && q.dayStart) {
    any.push(
      and(
        same(patients.lastName, q.lastName),
        sql`${patients.dateOfBirth} >= ${ts(q.dayStart)}`,
        sql`${patients.dateOfBirth} < ${ts(new Date(q.dayStart.getTime() + 86_400_000))}`
      )!
    );
  }
  if (q.phoneDigits) {
    // Digits only, so the pattern is safe: each digit, any non-digits between, at the end.
    const digits = q.phoneDigits.replace(/\D/g, '');
    any.push(sql`${patients.phone} ~ ${`${digits.split('').join('\\D*')}\\D*$`}`);
  }
  if (!any.length) return [];
  const excludeId = q.excludeId?.toLowerCase();
  const exclude = excludeId && isHexId(excludeId) ? excludeId : null;
  return db
    .select({
      _id: patients.id,
      firstName: patients.firstName,
      middleName: patients.middleName,
      lastName: patients.lastName,
      suffix: patients.suffix,
      patientCode: patients.patientCode,
      dateOfBirth: patients.dateOfBirth,
      phone: patients.phone,
    })
    .from(patients)
    .where(patientInTenant(tenantId, or(...any), exclude ? ne(patients.id, exclude) : undefined))
    .orderBy(desc(patients.updatedAt), desc(patients.id))
    .limit(5);
}

// ── Public REST API (v1) ─────────────────────────────────────────────────────────────────

const apiColumns = {
  id: patients.id,
  patientCode: patients.patientCode,
  firstName: patients.firstName,
  middleName: patients.middleName,
  lastName: patients.lastName,
  suffix: patients.suffix,
  dateOfBirth: patients.dateOfBirth,
  sex: patients.sex,
  email: patients.email,
  phone: patients.phone,
  addressStreet: patients.addressStreet,
  addressCity: patients.addressCity,
  addressState: patients.addressState,
  addressZipCode: patients.addressZipCode,
  active: patients.active,
  createdAt: patients.createdAt,
  updatedAt: patients.updatedAt,
};

type ApiRow = { [K in keyof typeof apiColumns]: (typeof apiColumns)[K]['_']['data'] | null };

/** The record shape lib/public-api's serializePatient reads. */
export type ApiPatient = {
  _id: string;
  patientCode?: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  suffix?: string;
  dateOfBirth: Date;
  sex: string;
  email?: string;
  phone: string;
  address?: { street?: string; city?: string; state?: string; zipCode?: string };
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
};

function apiPatient(r: ApiRow): ApiPatient {
  const address = Object.fromEntries(
    Object.entries({ street: r.addressStreet, city: r.addressCity, state: r.addressState, zipCode: r.addressZipCode }).filter(
      ([, v]) => v != null
    )
  );
  return {
    _id: r.id!,
    ...(r.patientCode != null ? { patientCode: r.patientCode } : {}),
    firstName: r.firstName!,
    ...(r.middleName != null ? { middleName: r.middleName } : {}),
    lastName: r.lastName!,
    ...(r.suffix != null ? { suffix: r.suffix } : {}),
    dateOfBirth: r.dateOfBirth!,
    sex: r.sex!,
    ...(r.email != null ? { email: r.email } : {}),
    phone: r.phone!,
    ...(Object.keys(address).length ? { address } : {}),
    active: r.active!,
    createdAt: r.createdAt!,
    updatedAt: r.updatedAt!,
  };
}

/**
 * A page of the clinic's patients for GET /api/v1/patients: newest id first, ids below `before`
 * (the cursor), `q` anywhere in the name, code, phone or email, updated on or after `updatedSince`.
 * Fetch limit + 1 to learn whether there is more.
 */
export async function apiListPatients(
  tenantId: string,
  q: { before?: string | null; search?: string; updatedSince?: Date | null; take: number },
  db: DbOrTx = getDb()
): Promise<ApiPatient[]> {
  const pattern = q.search ? likeText(q.search) : null;
  const rows = await db
    .select(apiColumns)
    .from(patients)
    .where(
      patientInTenant(
        tenantId,
        q.before ? lt(patients.id, q.before.toLowerCase()) : undefined,
        pattern
          ? or(
              ilike(patients.firstName, pattern),
              ilike(patients.lastName, pattern),
              ilike(patients.patientCode, pattern),
              ilike(patients.phone, pattern),
              ilike(patients.email, pattern)
            )
          : undefined,
        q.updatedSince ? gte(patients.updatedAt, q.updatedSince) : undefined
      )
    )
    .orderBy(desc(patients.id))
    .limit(q.take);
  return rows.map(apiPatient);
}

/** One patient of the clinic for GET /api/v1/patients/:id. */
export async function apiGetPatient(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<ApiPatient | null> {
  const wanted = id.toLowerCase();
  if (!isHexId(wanted)) return null;
  const [row] = await db.select(apiColumns).from(patients).where(patientInTenant(tenantId, eq(patients.id, wanted)));
  return row ? apiPatient(row) : null;
}
