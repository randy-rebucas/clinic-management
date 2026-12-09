import 'server-only';
import { Types } from 'mongoose';
import { isHexId } from '@/lib/db/ids';
import {
  emcrAccountsManaging,
  ensureEmcrAccountForSelf,
  findEmcrAccount,
  mergeEmcrAccountInto,
  setEmcrSelfPatient,
  type EmcrAccountLean,
  type EmcrDependent,
} from '@/lib/data/emcr-accounts';
import { activeFamilyRecords } from '@/lib/data/patient-family';
import { getSignInPatient, type SignInPatient } from '@/lib/data/patient-auth';
import { clinicDisplayNames } from '@/lib/data/tenants';
import { adulthoodDate, isMinor, personRecordIds, type FamilyAccess, type FamilyMember } from '@/lib/patient-family';
import type { PatientSessionPayload } from '@/app/lib/dal';
import { normalizePhone } from '@/lib/phone';

/**
 * eMCR accounts (lib/data/emcr-accounts.ts, Postgres): one verified phone number holding the
 * person's own clinic records and the records they manage.
 *
 * Sessions: an eMCR sign-in is still a patient token, with `acc` naming the account. Its subject
 * (`patientId`) is the holder's own record, or for a guardian-only account one of the managed
 * records with `rel: 'guardian'` (app/lib/patient-auth.ts then refuses credential actions on it).
 */

const CACHE_TTL_MS = 30 * 1000;

export type { EmcrAccountLean, EmcrDependent };

/**
 * Whether an account-held dependent link is still in force: staff-approved links always, links
 * made by phone + birth date only while the dependent is a minor (as `Patient.guardians`).
 */
export function accountDependentActive(
  dependent: Pick<EmcrDependent, 'source'>,
  dateOfBirth: unknown,
  now = new Date()
): boolean {
  return dependent.source === 'clinic' || isMinor(dateOfBirth, now);
}

/** The account's dependent links still in force, with each dependent's person record ids. */
export async function activeAccountDependents(
  account: Pick<EmcrAccountLean, 'dependents'>,
  now = new Date()
): Promise<{ link: EmcrDependent; recordIds: Types.ObjectId[] }[]> {
  const links = account.dependents ?? [];
  if (!links.length) return [];
  const records = await activeFamilyRecords(links.map((d) => d.patientId));
  const dob = new Map(records.map((r) => [r._id, r.dateOfBirth]));
  const active = links.filter((d) => dob.has(d.patientId) && accountDependentActive(d, dob.get(d.patientId), now));
  return Promise.all(active.map(async (link) => ({ link, recordIds: await personRecordIds(link.patientId) })));
}

const managesCache = new Map<string, { access: FamilyAccess | null; expires: number }>();

/**
 * Whether the account manages the person whose record is `patientId` through its own
 * `dependents` list (guardian-only accounts). Links on `Patient.guardians` are checked by
 * canActFor instead. Cached briefly, like canActFor.
 */
export async function accountManages(accountId: string, patientId: string): Promise<boolean> {
  return (await accountAccess(accountId, patientId)) !== null;
}

/**
 * accountManages with the link's clinic scope (as familyAccess): a staff-approved link opens
 * only the approving clinic's records, a phone + birth date link opens all of them.
 */
export async function accountAccess(accountId: string, patientId: string): Promise<FamilyAccess | null> {
  if (!isHexId(accountId) || !isHexId(patientId)) return null;
  const key = `${accountId}:${patientId}`;
  const cached = managesCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.access;

  const account = await findEmcrAccount({ id: accountId });
  let access: FamilyAccess | null = null;
  if (account && !account.disabled && account.dependents?.length) {
    for (const d of await activeAccountDependents(account)) {
      if (!d.recordIds.some((id) => String(id) === patientId)) continue;
      const scope = dependentLinkScope(d.link);
      if (!scope.tid) {
        access = {};
        break;
      }
      access = access ?? scope;
    }
  }
  managesCache.set(key, { access, expires: Date.now() + CACHE_TTL_MS });
  if (managesCache.size > 5000) {
    const now = Date.now();
    for (const [k, entry] of managesCache) if (entry.expires < now) managesCache.delete(k);
  }
  return access;
}

/** The clinic scope a dependent link grants: staff and contact-number links stay at their clinic. */
function dependentLinkScope(link: Pick<EmcrDependent, 'source' | 'tenantId'>): FamilyAccess {
  return link.tenantId ? { tid: String(link.tenantId) } : {};
}

/** Drop cached decisions after an account's links change. */
export function forgetAccountCache(): void {
  managesCache.clear();
}

/**
 * The eMCR account behind a patient session: the one named by `acc`, else (password or QR
 * sign-ins) the account whose holder is the signed-in person. Null when there is none yet.
 */
export async function findAccountForSession(
  session: Pick<PatientSessionPayload, 'acc' | 'patientId' | 'guardianId'>
): Promise<EmcrAccountLean | null> {
  if (session.acc && isHexId(session.acc)) return findEmcrAccount({ id: session.acc });
  const holder = session.guardianId ?? session.patientId;
  const ids = await personRecordIds(holder);
  if (!ids.length) return null;
  return findEmcrAccount({ selfPatientIds: ids });
}

/**
 * The account for a session, created for the signed-in person when they have none yet (a
 * patient who only ever signed in with a password or a QR). Never creates one for a guardian
 * session: those always carry `acc`.
 */
export async function ensureAccountForSession(
  session: Pick<PatientSessionPayload, 'acc' | 'patientId' | 'guardianId' | 'rel'>
): Promise<EmcrAccountLean | null> {
  const found = await findAccountForSession(session);
  if (found || session.acc || session.rel === 'guardian') return found;
  const holder = String(session.guardianId ?? session.patientId);
  if (!isHexId(holder)) return null;
  return ensureEmcrAccountForSelf(holder);
}

/**
 * Accounts that manage `patientId` through `dependents`, as the record ids their devices sign in
 * with (holder's records, or the managed records for a guardian-only account). For pushes.
 */
export async function accountManagerRecordIds(
  patientId: string,
  tenantId?: string | Types.ObjectId | null
): Promise<Types.ObjectId[]> {
  const ids = await personRecordIds(patientId);
  if (!ids.length) return [];
  const accounts = await emcrAccountsManaging(ids, 20);
  const out = new Map<string, Types.ObjectId>();
  for (const account of accounts) {
    const dependents = await activeAccountDependents(account);
    // A staff-approved link only hears about its own clinic.
    const manages = dependents.some((d) => {
      const scope = dependentLinkScope(d.link);
      return (!scope.tid || (!!tenantId && scope.tid === String(tenantId))) && d.recordIds.some((id) => ids.some((own) => String(own) === String(id)));
    });
    if (!manages) continue;
    if (account.selfPatientId) for (const id of await personRecordIds(account.selfPatientId)) out.set(String(id), id);
    for (const d of dependents) for (const id of d.recordIds) out.set(String(id), id);
  }
  for (const own of ids) out.delete(String(own));
  return [...out.values()];
}

/**
 * Attach `selfPatientId` to `accountId`. When another account already holds that person (made
 * from a password sign-in, without a phone), it is folded into this one: its activation and
 * dependents move over, so a voucher redeemed before the first phone sign-in is kept.
 */
export async function attachSelf(accountId: unknown, selfPatientId: unknown): Promise<void> {
  const target = String(accountId);
  const self = String(selfPatientId);
  const ids = await personRecordIds(self);
  const holders = await Promise.all(ids.map((id) => findEmcrAccount({ selfPatientIds: [id] })));
  const other = holders.find((a) => a && a._id !== target) ?? null;
  if (other) {
    const current = await findEmcrAccount({ id: target });
    const keepOther =
      !!other.activation?.expiresAt &&
      (!current?.activation?.expiresAt || new Date(other.activation.expiresAt) > new Date(current.activation.expiresAt));
    await mergeEmcrAccountInto(target, other._id, self, keepOther);
  } else {
    await setEmcrSelfPatient(target, self);
  }
  forgetAccountCache();
}

/**
 * The account's own dependents (guardian-only accounts), in the shape of the family list
 * (`FamilyMember`), so the app shows them the same way as `Patient.guardians` links.
 */
export async function listAccountDependents(
  account: Pick<EmcrAccountLean, 'dependents'>,
  now = new Date(),
  scope: { tenantId?: string } = {}
): Promise<FamilyMember[]> {
  const tenant = scope.tenantId && isHexId(scope.tenantId) ? scope.tenantId.toLowerCase() : undefined;
  // A clinic-scoped session sees only links and records of its clinic.
  const active = (await activeAccountDependents(account, now)).filter(
    (d) => !tenant || !d.link.tenantId || d.link.tenantId === tenant
  );
  if (!active.length) return [];
  const records = await activeFamilyRecords(active.flatMap((d) => d.recordIds), tenant);
  const names = await clinicDisplayNames(records.flatMap((r) => r.tenantIds));

  return active.flatMap(({ link, recordIds }) => {
    const mine = records.filter((r) => recordIds.some((id) => String(id) === String(r._id)));
    const main = mine.find((r) => String(r._id) === String(link.patientId)) ?? mine[0];
    if (!main) return [];
    const adult = adulthoodDate(main.dateOfBirth);
    const source: FamilyMember['source'] = link.source === 'clinic' ? 'clinic' : 'phone';
    return [
      {
        id: String(main._id),
        firstName: main.firstName,
        lastName: main.lastName,
        dateOfBirth: main.dateOfBirth ? new Date(main.dateOfBirth).toISOString().slice(0, 10) : null,
        sex: main.sex ?? null,
        relationship: link.relationship ?? null,
        source,
        accessEndsAt: source === 'phone' && adult ? adult.toISOString().slice(0, 10) : null,
        clinics: [...new Set(mine.flatMap((r) => r.tenantIds))].map((id) => names.get(id)).filter((n): n is string => !!n),
      },
    ];
  });
}

/**
 * Who a fresh eMCR session signs in as: the holder's own record, else (guardian-only) the first
 * record they manage. Null when the account has no usable profile yet.
 */
export async function accountSessionSubject(
  account: EmcrAccountLean
): Promise<{ patient: SignInPatient; rel?: 'guardian' } | null> {
  if (account.selfPatientId) {
    const self = await getSignInPatient(account.selfPatientId);
    // Only while the record still carries the account's number: after the clinic changes it (new
    // SIM, typo fixed), whoever holds the old number must not keep signing in as this person.
    const samePhone = !!self?.phone && !!account.phone && normalizePhone(self.phone) === normalizePhone(account.phone);
    if (self && self.active !== false && samePhone) return { patient: self };
  }
  for (const { link } of await activeAccountDependents(account)) {
    const record = await getSignInPatient(link.patientId);
    if (record && record.active !== false) return { patient: record, rel: 'guardian' };
  }
  return null;
}
