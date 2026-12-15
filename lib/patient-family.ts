import 'server-only';
import { normalizePhone } from '@/lib/phone';
import { phoneVariants } from '@/app/api/patients/auth/shared';
import { linkedRecords } from '@/app/api/patients/me/_lib/linked-records';
import { isHexId } from '@/lib/db/ids';
import { clinicDisplayNames } from '@/lib/data/tenants';
import {
  addGuardianLinks,
  familyGroupRecords,
  getFamilyRecord,
  guardianSignInRecordIds,
  joinLoginGroup,
  recordsGuardedBy,
  recordsOnPhone,
  removeGuardianLinks,
  setClinicGuardian,
  type FamilyRecord,
  type GuardianLink,
} from '@/lib/data/patient-family';

/**
 * Family accounts: one app login manages other people's records (a parent and their children,
 * an adult child and an elderly parent). The dependent's record lists the guardian under
 * `guardians`; the app then sends `X-Patient-Profile: <dependent id>` and every patient route
 * answers for the dependent (app/lib/patient-auth.ts).
 *
 * Two ways in, chosen so nobody gains access to another adult's records on their own say-so:
 * - `phone`: the guardian proves their phone by OTP and adds a minor whose clinic record carries
 *   that same phone number. Lapses automatically when the dependent turns 18.
 * - `clinic`: staff link the two records at the front desk, after checking consent in person.
 *   Needed for adults (elderly parents) and for children registered under another number.
 *
 * Storage is Postgres (lib/data/patient-family.ts). Ids are lowercase 24-hex strings.
 */

export const ADULT_AGE = 18;
const MAX_DEPENDENTS = 20;
const CACHE_TTL_MS = 30 * 1000;

export const FAMILY_RELATIONSHIPS = ['child', 'parent', 'spouse', 'sibling', 'grandparent', 'grandchild', 'other'] as const;

export type GuardianEntry = {
  patient: string;
  relationship?: string;
  source: 'phone' | 'clinic';
  tenantId?: string;
  addedAt?: Date;
};

export type FamilyMember = {
  /** The dependent's record id: what the app sends as `X-Patient-Profile`. */
  id: string;
  /** Every record of this person in view, `id` included: a push may name any of them. */
  recordIds: string[];
  firstName: string;
  lastName: string;
  dateOfBirth: string | null;
  sex: string | null;
  relationship: string | null;
  source: 'phone' | 'clinic';
  /** For `phone` links: when access lapses (the 18th birthday). */
  accessEndsAt: string | null;
  clinics: string[];
};

export type FamilySuggestion = {
  /** Opaque; send back to POST /api/patients/me/family. */
  key: string;
  firstName: string;
  lastInitial: string;
  birthYear: number | null;
  clinics: string[];
};

/** The day this person turns `ADULT_AGE`, or null without a usable birth date. */
export function adulthoodDate(dateOfBirth: unknown): Date | null {
  if (!dateOfBirth) return null;
  const dob = new Date(dateOfBirth as string | Date);
  if (isNaN(dob.getTime())) return null;
  return new Date(Date.UTC(dob.getUTCFullYear() + ADULT_AGE, dob.getUTCMonth(), dob.getUTCDate()));
}

export function isMinor(dateOfBirth: unknown, now = new Date()): boolean {
  const adult = adulthoodDate(dateOfBirth);
  return adult !== null && now < adult;
}

/** A guardianship still grants access: staff links always, phone links only while a minor. */
export function guardianshipActive(entry: Pick<GuardianEntry, 'source'>, dependentDob: unknown, now = new Date()): boolean {
  return entry.source === 'clinic' || (entry.source === 'phone' && isMinor(dependentDob, now));
}

/** Every record id of the person `patientId` belongs to (their own plus phone-linked ones). */
export async function personRecordIds(patientId: unknown): Promise<string[]> {
  const patient = await getFamilyRecord(String(patientId).toLowerCase());
  if (!patient) return [];
  return (await linkedRecords(patient)).patientIds;
}

/** The records of the dependent's person a guardian link may sit on (one per clinic). */
async function dependentRecords(dependent: FamilyRecord): Promise<FamilyRecord[]> {
  return dependent.accountId ? familyGroupRecords(dependent.accountId, MAX_DEPENDENTS) : [dependent];
}

/**
 * What a family link lets the guardian see: `tid` narrows the dependent's view to one clinic.
 * A staff (`clinic`) link was consented to at one clinic's desk, so it only opens that clinic's
 * records; a `phone` link (the guardian's own proven number is on the minor's record) opens all.
 */
export type FamilyAccess = { tid?: string };

const actCache = new Map<string, { access: FamilyAccess | null; expires: number }>();

/**
 * Whether the person signed in as `guardianId` may act for the person whose record is
 * `dependentId`. Checked on every request that carries `X-Patient-Profile`; cached briefly, like
 * session revocation, so unlinking takes effect within seconds.
 */
export async function canActFor(guardianId: string, dependentId: string): Promise<boolean> {
  return (await familyAccess(guardianId, dependentId)) !== null;
}

/** canActFor with the clinic scope of the link: null when there is no link in force. */
export async function familyAccess(guardianId: string, dependentId: string): Promise<FamilyAccess | null> {
  if (!isHexId(guardianId) || !isHexId(dependentId)) return null;
  const key = `${guardianId}:${dependentId}`;
  const cached = actCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.access;

  const access = await checkActFor(guardianId, dependentId);
  actCache.set(key, { access, expires: Date.now() + CACHE_TTL_MS });
  if (actCache.size > 5000) {
    const now = Date.now();
    for (const [k, entry] of actCache) if (entry.expires < now) actCache.delete(k);
  }
  return access;
}

/** Drop cached decisions after a link changes, so this instance applies it at once. */
function forgetActCache(): void {
  actCache.clear();
}

async function checkActFor(guardianId: string, dependentId: string): Promise<FamilyAccess | null> {
  const guardianIds = await personRecordIds(guardianId);
  if (!guardianIds.length || guardianIds.some((id) => String(id) === dependentId)) return null;

  const dependent = await getFamilyRecord(dependentId);
  if (!dependent || dependent.active === false) return null;

  const guardianKeys = new Set(guardianIds.map(String));
  let clinicScope: string | undefined;
  for (const record of await dependentRecords(dependent)) {
    for (const g of record.guardians) {
      if (!guardianKeys.has(g.patient) || !guardianshipActive(g, record.dateOfBirth ?? dependent.dateOfBirth)) continue;
      if (g.source === 'phone' && !g.tenantId) return {};
      // A staff or contact-number link counts only at its clinic (legacy staff links: the record's clinic).
      const tenant = g.tenantId ?? record.tenantIds[0];
      if (tenant && !clinicScope) clinicScope = tenant;
    }
  }
  return clinicScope ? { tid: clinicScope } : null;
}

/** A clinic-scoped session's clinic (`tid`), as the filter value; undefined when unscoped. */
export type FamilyScope = { tenantId?: string };

function scopeTenant(scope: FamilyScope): string | undefined {
  return scope.tenantId && isHexId(scope.tenantId) ? scope.tenantId.toLowerCase() : undefined;
}

/** A link made at another clinic than the session's scope doesn't show there. */
function linkInScope(entry: Pick<GuardianLink, 'tenantId'>, tenant: string | undefined): boolean {
  return !tenant || !entry.tenantId || entry.tenantId === tenant;
}

/**
 * The people this guardian manages, one entry per person (records of one person at several
 * clinics are folded together). Lapsed phone links are left out. With `scope.tenantId` (a
 * clinic-scoped session) only that clinic's records and links count.
 */
export async function listDependents(
  guardianIds: unknown[],
  now = new Date(),
  scope: FamilyScope = {}
): Promise<FamilyMember[]> {
  if (!guardianIds.length) return [];
  const guardianKeys = new Set(guardianIds.map(String));
  const tenant = scopeTenant(scope);

  const records = await recordsGuardedBy(guardianIds, MAX_DEPENDENTS * 3, tenant);

  const people = new Map<string, { record: FamilyRecord; entry: GuardianLink; recordIds: string[]; tenantIds: string[] }>();
  for (const record of records) {
    const entry = record.guardians.find(
      (g) => guardianKeys.has(g.patient) && guardianshipActive(g, record.dateOfBirth, now) && linkInScope(g, tenant)
    );
    if (!entry) continue;
    const personKey = String(record.accountId ?? record._id);
    const existing = people.get(personKey);
    if (existing) {
      existing.recordIds.push(String(record._id));
      existing.tenantIds.push(...record.tenantIds);
      // A staff link outlives a phone link; show the stronger one.
      if (existing.entry.source === 'phone' && entry.source === 'clinic') existing.entry = entry;
    } else {
      people.set(personKey, { record, entry, recordIds: [String(record._id)], tenantIds: [...record.tenantIds] });
    }
  }

  const names = await clinicDisplayNames([...people.values()].flatMap((p) => p.tenantIds));
  return [...people.values()]
    .slice(0, MAX_DEPENDENTS)
    .map(({ record, entry, recordIds, tenantIds }) => {
      const adult = adulthoodDate(record.dateOfBirth);
      return {
        id: String(record._id),
        recordIds,
        firstName: record.firstName,
        lastName: record.lastName,
        dateOfBirth: record.dateOfBirth ? new Date(record.dateOfBirth).toISOString().slice(0, 10) : null,
        sex: record.sex ?? null,
        relationship: entry.relationship ?? null,
        source: entry.source,
        accessEndsAt: entry.source === 'phone' && adult ? adult.toISOString().slice(0, 10) : null,
        clinics: [...new Set(tenantIds.map(String))].map((id) => names.get(id)).filter((n): n is string => !!n),
      };
    })
    .sort((a, b) => (a.dateOfBirth ?? '').localeCompare(b.dateOfBirth ?? ''));
}

function suggestionKey(record: { firstName: string; dateOfBirth?: Date }): string | null {
  if (!record.dateOfBirth) return null;
  const day = new Date(record.dateOfBirth).toISOString().slice(0, 10);
  return Buffer.from(`${day}|${record.firstName.trim().toLowerCase()}`).toString('base64url');
}

/**
 * Minors registered at any clinic with this guardian's own phone number, not yet in the family.
 * Records of one child at several clinics (same first name and birth date) come back as one
 * suggestion. Only first name, last initial and birth year are shown before the guardian adds them.
 */
async function phoneMinorRecords(guardian: FamilyRecord, guardianIds: string[], now: Date, tenant?: string) {
  if (!guardian.phone || !normalizePhone(guardian.phone)) return [];
  const candidates = await recordsOnPhone(phoneVariants(guardian.phone), guardianIds, MAX_DEPENDENTS * 3, tenant);
  return candidates.filter((c) => isMinor(c.dateOfBirth, now));
}

/** Suggestions for this guardian; with `scope.tenantId` only minors registered at that clinic. */
export async function findFamilySuggestions(
  guardianId: string,
  now = new Date(),
  scope: FamilyScope = {}
): Promise<FamilySuggestion[]> {
  const guardian = await getFamilyRecord(guardianId);
  if (!guardian) return [];
  const guardianIds = (await linkedRecords(guardian)).patientIds;
  const guardianKeys = new Set(guardianIds.map(String));

  const groups = new Map<string, { record: FamilyRecord; tenantIds: string[]; linked: boolean }>();
  for (const record of await phoneMinorRecords(guardian, guardianIds, now, scopeTenant(scope))) {
    const key = suggestionKey(record);
    if (!key) continue;
    const linked = record.guardians.some((g) => guardianKeys.has(g.patient));
    const group = groups.get(key);
    if (group) {
      group.tenantIds.push(...record.tenantIds);
      group.linked = group.linked && linked;
    } else {
      groups.set(key, { record, tenantIds: [...record.tenantIds], linked });
    }
  }

  const open = [...groups.entries()].filter(([, g]) => !g.linked);
  const names = await clinicDisplayNames(open.flatMap(([, g]) => g.tenantIds));
  return open.map(([key, { record, tenantIds }]) => ({
    key,
    firstName: record.firstName,
    lastInitial: record.lastName ? `${record.lastName.trim()[0]?.toUpperCase() ?? ''}.` : '',
    birthYear: record.dateOfBirth ? new Date(record.dateOfBirth).getUTCFullYear() : null,
    clinics: [...new Set(tenantIds.map(String))].map((id) => names.get(id)).filter((n): n is string => !!n),
  }));
}

/**
 * Add the minor behind suggestion `key` to this guardian's family: every record of that child
 * that carries the guardian's phone gets a `phone` guardianship, and the records are linked into
 * one person (shared `accountId`) so the child's profile shows every clinic.
 * Returns the dependent's record id, or null when the key no longer matches anyone.
 */
export async function addPhoneDependent(
  guardianId: string,
  key: string,
  relationship: string | undefined,
  now = new Date(),
  scope: FamilyScope = {}
): Promise<string | null> {
  const guardian = await getFamilyRecord(guardianId);
  if (!guardian) return null;
  const guardianIds = (await linkedRecords(guardian)).patientIds;
  const guardianKeys = new Set(guardianIds.map(String));

  const members = (await phoneMinorRecords(guardian, guardianIds, now, scopeTenant(scope))).filter((r) => suggestionKey(r) === key);
  if (!members.length) return null;

  const memberIds = members.map((m) => m._id);
  const groups = [...new Set(members.map((m) => m.accountId).filter((id): id is string => !!id))];
  if (members.length > 1 || groups.length > 1) {
    await joinLoginGroup(groups[0] ?? memberIds[0], memberIds, groups);
  }

  const fresh = members.filter((m) => !m.guardians.some((g) => guardianKeys.has(g.patient))).map((m) => m._id);
  await addGuardianLinks(fresh, { guardianId, relationship: relationship || 'child', source: 'phone', addedAt: now });
  forgetActCache();
  return String(memberIds[0]);
}

/**
 * Remove this guardian (any of their records) from every record of the dependent's person.
 * With `tenantId` (staff unlinking at the desk) only that clinic's records and links are touched:
 * a clinic cannot undo what another clinic set up. Returns false when there was nothing to remove.
 */
export async function removeDependent(
  guardianIds: unknown[],
  dependentId: string,
  options: { tenantId?: unknown } = {}
): Promise<boolean> {
  if (!isHexId(dependentId)) return false;
  const dependentIds = await personRecordIds(dependentId);
  if (!dependentIds.length) return false;
  const removed = await removeGuardianLinks(dependentIds, guardianIds, options.tenantId ? String(options.tenantId) : undefined);
  forgetActCache();
  return removed > 0;
}

/**
 * Staff link: `guardianId` may manage `dependentId` (both registered at `tenantId`).
 * Replaces an earlier link between the two, keeping one entry per guardian record.
 */
export async function addClinicGuardian(options: {
  dependentId: unknown;
  guardianId: unknown;
  tenantId: unknown;
  relationship?: string;
  addedBy?: string;
}): Promise<void> {
  await setClinicGuardian({
    dependentId: String(options.dependentId),
    guardianId: String(options.guardianId),
    tenantId: String(options.tenantId),
    relationship: options.relationship,
    addedById: options.addedBy,
  });
  forgetActCache();
}

/**
 * Record ids whose app devices should also hear about `dependentId` (its active guardians, on
 * every record they sign in with). Empty when nobody manages this record.
 */
export async function guardianRecordIds(
  dependentId: unknown,
  tenantId?: unknown,
  now = new Date()
): Promise<string[]> {
  const dependent = await getFamilyRecord(String(dependentId).toLowerCase());
  if (!dependent) return [];
  const records = await dependentRecords(dependent);

  // A staff link only hears about the clinic that made it (as familyAccess).
  const inScope = (g: GuardianLink, r: FamilyRecord) => {
    if (g.source === 'phone' && !g.tenantId) return true;
    const linkTenant = g.tenantId ?? r.tenantIds[0];
    return !!tenantId && !!linkTenant && linkTenant === String(tenantId);
  };
  const direct = records.flatMap((r) =>
    r.guardians.filter((g) => guardianshipActive(g, r.dateOfBirth ?? dependent.dateOfBirth, now) && inScope(g, r)).map((g) => g.patient)
  );
  if (!direct.length) return [];
  return guardianSignInRecordIds(direct, 100);
}
