import 'server-only';

import { and, asc, desc, eq, gte, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { memberships, membershipTransactions, patients, prescriptions, tenants, visits } from '@/lib/db/schema';
import { getPatientRecord, type PatientDoc } from '@/lib/data/patients';
import type { MembershipTier } from '@/lib/memberships';
import type { PatientEmergencyContact } from '@/lib/db/schema/patients';

/**
 * The patient app's own-account reads and writes (Postgres): the profile (app/api/patients/me),
 * its picture, the clinics and memberships lists, and the self-serve sign-in QR's last-visit
 * questions. Replaces the models/Patient, Tenant, Membership, Visit and Prescription calls there.
 */

const hex = (id: unknown) => {
  const v = String(id ?? '').toLowerCase();
  return isHexId(v) ? v : null;
};
const hexes = (ids: unknown[]) => [...new Set(ids.map(hex).filter((v): v is string => !!v))];

// ── Profile ──────────────────────────────────────────────────────────────────────────────

export type PatientProfile = {
  /** The record as Mongoose's lean gave it (no files, no auth fields). */
  doc: PatientDoc;
  active: boolean;
  tenantIds: string[];
  hasPassword: boolean;
  hasProfileImage: boolean;
  /** Only when asked for (`withPhoto`). */
  profileImage?: string | null;
};

/** The signed-in record for the profile screen, or null when there is none. */
export async function patientProfile(id: string, withPhoto: boolean, db: DbOrTx = getDb()): Promise<PatientProfile | null> {
  const pid = hex(id);
  if (!pid) return null;
  const [doc, [flags]] = await Promise.all([
    getPatientRecord(pid, db),
    db
      .select({
        hasPassword: sql<boolean>`coalesce(${patients.password}, '') <> ''`,
        hasProfileImage: sql<boolean>`coalesce(${patients.profileImage}, '') <> ''`,
        profileImage: withPhoto ? patients.profileImage : sql<null>`null`,
      })
      .from(patients)
      .where(eq(patients.id, pid)),
  ]);
  if (!doc || !flags) return null;
  return {
    doc,
    active: doc.active !== false,
    tenantIds: (doc.tenantIds as string[] | undefined) ?? [],
    hasPassword: flags.hasPassword,
    hasProfileImage: flags.hasProfileImage,
    ...(withPhoto ? { profileImage: flags.profileImage || null } : {}),
  };
}

export type PatientSelfUpdate = {
  contacts?: { email?: string; address?: string };
  address?: { street?: string; city?: string; state?: string; zipCode?: string };
  emergencyContact?: PatientEmergencyContact;
};

/**
 * The patient's own edit of their contact details, address and emergency contact. Only the
 * fields given change (a sub-field left out keeps its value). Returns the record, or null when
 * there is none.
 */
export async function updatePatientSelf(id: string, input: PatientSelfUpdate, db: DbOrTx = getDb()): Promise<PatientDoc | null> {
  const pid = hex(id);
  if (!pid) return null;
  const set: Partial<typeof patients.$inferInsert> = {};
  const c = input.contacts ?? {};
  if (c.email !== undefined) set.contactsEmail = c.email;
  if (c.address !== undefined) set.contactsAddress = c.address;
  const a = input.address ?? {};
  if (a.street !== undefined) set.addressStreet = a.street;
  if (a.city !== undefined) set.addressCity = a.city;
  if (a.state !== undefined) set.addressState = a.state;
  if (a.zipCode !== undefined) set.addressZipCode = a.zipCode;
  const ec = Object.fromEntries(Object.entries(input.emergencyContact ?? {}).filter(([, v]) => v !== undefined));
  const values: Record<string, unknown> = { ...set };
  if (Object.keys(ec).length) {
    values.emergencyContact = sql`coalesce(${patients.emergencyContact}, '{}'::jsonb) || ${JSON.stringify(ec)}::jsonb`;
  }
  const [row] = await db
    .update(patients)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(patients.id, pid))
    .returning({ id: patients.id });
  return row ? getPatientRecord(pid, db) : null;
}

/** Set (or with null, remove) the picture of an active record. False when no active record matched. */
export async function setPatientPhoto(id: string, value: string | null, db: DbOrTx = getDb()): Promise<boolean> {
  const pid = hex(id);
  if (!pid) return false;
  const rows = await db
    .update(patients)
    .set({ profileImage: value, updatedAt: new Date() })
    .where(and(eq(patients.id, pid), eq(patients.active, true)))
    .returning({ id: patients.id });
  return rows.length > 0;
}

// ── Clinics ──────────────────────────────────────────────────────────────────────────────

export type PatientClinicRow = {
  tenantId: string;
  name: string;
  subdomain: string | null;
  logo: string | null;
  address: unknown;
  phone: string | null;
  lastVisitAt: Date | null;
};

/**
 * The clinics in `tenantIds` that are not closed, with the person's last (non-draft) visit there.
 */
export async function patientClinicRows(patientIds: string[], tenantIds: string[], db: DbOrTx = getDb()): Promise<PatientClinicRow[]> {
  const tids = hexes(tenantIds);
  const pids = hexes(patientIds);
  if (!tids.length) return [];
  const [rows, last] = await Promise.all([
    db
      .select({
        id: tenants.id,
        name: tenants.name,
        displayName: tenants.displayName,
        subdomain: tenants.subdomain,
        address: tenants.address,
        phone: tenants.phone,
        logo: sql<string | null>`${tenants.settings} ->> 'logo'`,
      })
      .from(tenants)
      .where(and(inArray(tenants.id, tids), ne(tenants.status, 'inactive'))),
    pids.length
      ? db
          .select({ tenantId: visits.tenantId, lastVisitAt: sql<Date>`max(${visits.date})`.mapWith(visits.date) })
          .from(visits)
          .where(and(inArray(visits.patientId, pids), inArray(visits.tenantId, tids), ne(visits.status, 'draft')))
          .groupBy(visits.tenantId)
      : Promise.resolve([] as { tenantId: string | null; lastVisitAt: Date }[]),
  ]);
  const lastBy = new Map(last.map((v) => [v.tenantId, v.lastVisitAt]));
  return rows.map((t) => ({
    tenantId: t.id,
    name: t.displayName || t.name,
    subdomain: t.subdomain ?? null,
    logo: t.logo ?? null,
    address: t.address ?? null,
    phone: t.phone ?? null,
    lastVisitAt: lastBy.get(t.id) ?? null,
  }));
}

/** Patient codes of these records, by id. */
export async function patientCodes(patientIds: string[], db: DbOrTx = getDb()): Promise<Map<string, string | null>> {
  const pids = hexes(patientIds);
  if (!pids.length) return new Map();
  const rows = await db.select({ id: patients.id, code: patients.patientCode }).from(patients).where(inArray(patients.id, pids));
  return new Map(rows.map((r) => [r.id, r.code ?? null]));
}

// ── Memberships ──────────────────────────────────────────────────────────────────────────

export type PatientMembershipCard = {
  _id: string;
  tenantId: string;
  clinicName: string;
  membershipNumber: string;
  tier: MembershipTier;
  status: string;
  points: number;
  totalPointsEarned: number;
  totalPointsRedeemed: number;
  joinDate: Date | null;
  expiryDate: Date | null;
  discountPercentage: number;
  benefits: string[];
  /** The last `historyLimit` transactions, oldest first (as Mongo's `$slice: -n`). */
  transactions: { type: string; points: number; description: string; createdAt: Date | null }[];
};

/**
 * The person's memberships at these clinics, leaving out clinics that closed their account
 * (status inactive), with the clinic's display name.
 */
export async function patientMembershipCards(
  patientIds: string[],
  tenantIds: string[],
  historyLimit: number,
  db: DbOrTx = getDb()
): Promise<PatientMembershipCard[]> {
  const pids = hexes(patientIds);
  const tids = hexes(tenantIds);
  if (!pids.length || !tids.length) return [];
  const rows = await db
    .select({
      id: memberships.id,
      tenantId: memberships.tenantId,
      clinicName: sql<string>`coalesce(nullif(${tenants.displayName}, ''), ${tenants.name}, '')`,
      membershipNumber: memberships.membershipNumber,
      tier: memberships.tier,
      status: memberships.status,
      points: memberships.points,
      totalPointsEarned: memberships.totalPointsEarned,
      totalPointsRedeemed: memberships.totalPointsRedeemed,
      joinDate: memberships.joinDate,
      expiryDate: memberships.expiryDate,
      discountPercentage: memberships.discountPercentage,
      benefits: memberships.benefits,
    })
    .from(memberships)
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(and(inArray(memberships.patientId, pids), inArray(memberships.tenantId, tids), ne(tenants.status, 'inactive')));
  if (!rows.length) return [];

  const ranked = db
    .select({
      membershipId: membershipTransactions.membershipId,
      position: membershipTransactions.position,
      type: membershipTransactions.type,
      points: membershipTransactions.points,
      description: membershipTransactions.description,
      createdAt: membershipTransactions.createdAt,
      rank: sql<number>`row_number() over (partition by ${membershipTransactions.membershipId} order by ${membershipTransactions.position} desc)`.as('rank'),
    })
    .from(membershipTransactions)
    .where(inArray(membershipTransactions.membershipId, rows.map((r) => r.id)))
    .as('ranked');
  const tx = await db
    .select()
    .from(ranked)
    .where(sql`${ranked.rank} <= ${historyLimit}`)
    .orderBy(asc(ranked.membershipId), asc(ranked.position));
  const txOf = new Map<string, PatientMembershipCard['transactions']>();
  for (const t of tx) {
    const list = txOf.get(t.membershipId) ?? [];
    list.push({ type: t.type, points: t.points, description: t.description, createdAt: t.createdAt ? new Date(t.createdAt) : null });
    txOf.set(t.membershipId, list);
  }

  return rows.map((r) => ({
    _id: r.id,
    tenantId: r.tenantId!,
    clinicName: r.clinicName,
    membershipNumber: r.membershipNumber ?? '',
    tier: r.tier as MembershipTier,
    status: r.status,
    points: r.points,
    totalPointsEarned: r.totalPointsEarned,
    totalPointsRedeemed: r.totalPointsRedeemed,
    joinDate: r.joinDate,
    expiryDate: r.expiryDate,
    discountPercentage: r.discountPercentage,
    benefits: r.benefits ?? [],
    transactions: txOf.get(r.id) ?? [],
  }));
}

// ── Self-serve sign-in QR ────────────────────────────────────────────────────────────────

/** The person's last few non-cancelled visits and prescriptions: date and doctor. */
export async function recentVisitEvents(
  patientId: string,
  tenantId: string | undefined,
  limit: number,
  db: DbOrTx = getDb()
): Promise<{ date: Date; providerId?: string }[]> {
  const pid = hex(patientId);
  if (!pid) return [];
  const tid = tenantId ? hex(tenantId) : null;
  if (tenantId && !tid) return [];
  const [vs, rx] = await Promise.all([
    db
      .select({ date: visits.date, providerId: visits.providerId })
      .from(visits)
      .where(and(eq(visits.patientId, pid), tid ? eq(visits.tenantId, tid) : undefined, ne(visits.status, 'cancelled')))
      .orderBy(desc(visits.date))
      .limit(limit),
    db
      .select({ date: prescriptions.issuedAt, providerId: prescriptions.prescribedById })
      .from(prescriptions)
      .where(and(eq(prescriptions.patientId, pid), tid ? eq(prescriptions.tenantId, tid) : undefined, ne(prescriptions.status, 'cancelled')))
      .orderBy(desc(prescriptions.issuedAt))
      .limit(limit),
  ]);
  return [...vs, ...rx]
    .filter((e) => e.date)
    .map((e) => ({ date: e.date as Date, providerId: e.providerId ?? undefined }));
}

/** Doctors (visit providers) who saw patients at these clinics since `since`. */
export async function recentVisitProviders(tenantIds: string[], since: Date, db: DbOrTx = getDb()): Promise<string[]> {
  const tids = hexes(tenantIds);
  if (!tids.length) return [];
  const rows = await db
    .selectDistinct({ id: visits.providerId })
    .from(visits)
    .where(and(inArray(visits.tenantId, tids), gte(visits.date, since), isNotNull(visits.providerId)));
  return rows.map((r) => r.id!).filter(Boolean);
}
