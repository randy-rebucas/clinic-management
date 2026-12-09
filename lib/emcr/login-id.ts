import 'server-only';
import { Types } from 'mongoose';
import { isHexId } from '@/lib/db/ids';
import { pgError, UNIQUE_VIOLATION } from '@/lib/db/errors';
import { emcrLoginIdsLike, findEmcrAccount, setEmcrLoginIdIfNone } from '@/lib/data/emcr-accounts';
import { getFamilyRecord } from '@/lib/data/patient-family';
import { tenantLocationCodes } from '@/lib/data/tenants';
import { personRecordIds } from '@/lib/patient-family';

/**
 * Structured eMCR login IDs: `<location>.<initials>.<YYYYMMDD>@myclinicsoft.solutions`, e.g.
 * `qc01.jdc.19900425@myclinicsoft.solutions` for Juan Dela Cruz, born 25 April 1990, first seen at
 * the clinic whose location code is QC01. A second person with the same parts gets `.2`, `.3`…
 *
 * A sign-in name only (with the account's password, like the mobile number): no mailbox exists
 * and nothing is ever sent to it. Assigned once, when the account first gets a password, and then
 * kept: a clinic changing its location code later doesn't rename anyone.
 */

export const LOGIN_ID_DOMAIN = (process.env.EMCR_LOGIN_DOMAIN || 'myclinicsoft.solutions').toLowerCase();
const MAX_INITIALS = 4;
const MAX_SUFFIX = 99;

/** First letter of every word of the names, accents removed: "Juan Dela Cruz" → "jdc", "Ma. Clara" → "mc". */
export function patientInitials(firstName?: string, lastName?: string): string {
  const words = `${firstName ?? ''} ${lastName ?? ''}`
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  return words
    .map((w) => w[0])
    .join('')
    .slice(0, MAX_INITIALS);
}

/** "19900425" from a birth date (UTC, as stored), or null. */
export function birthDigits(value: unknown): string | null {
  if (!value) return null;
  const date = new Date(value as string | Date);
  if (isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

/** The ID before any tie-breaker, or null when a part is missing. */
export function baseLoginId(locationCode: string | undefined, record: { firstName?: string; lastName?: string; dateOfBirth?: unknown }): string | null {
  const loc = (locationCode ?? '').toLowerCase();
  const initials = patientInitials(record.firstName, record.lastName);
  const born = birthDigits(record.dateOfBirth);
  if (!/^[a-z0-9]{2,6}$/.test(loc) || !initials || !born) return null;
  return `${loc}.${initials}.${born}`;
}

/** The first of `base`, `base.2`, `base.3`… not in `taken`. */
export function nextFreeLoginId(base: string, taken: Iterable<string>): string | null {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; n <= MAX_SUFFIX; n++) if (!used.has(`${base}.${n}`)) return `${base}.${n}`;
  return null;
}

/** The local part of a typed login ID (`…@myclinicsoft.solutions`, any case), or null. */
export function parseLoginId(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const value = input.trim().toLowerCase();
  const suffix = `@${LOGIN_ID_DOMAIN}`;
  if (!value.endsWith(suffix)) return null;
  const local = value.slice(0, -suffix.length);
  return /^[a-z0-9]{2,6}\.[a-z]{1,4}\.\d{8}(\.\d{1,2})?$/.test(local) ? local : null;
}

export function fullLoginId(local: string | undefined | null): string | null {
  return local ? `${local}@${LOGIN_ID_DOMAIN}` : null;
}

/**
 * Give the account its login ID if it has none yet. Needs the holder's own record (a guardian-only
 * account has no name or birth date of its own and keeps signing in with the mobile number) and a
 * clinic of that person with a location code: `preferTenantId` (e.g. the clinic that issued the
 * invite) first, then the record's clinics. Returns the local part, or null when none can be made.
 */
export async function ensureLoginId(accountId: Types.ObjectId | string, preferTenantId?: Types.ObjectId | string): Promise<string | null> {
  const account = await findEmcrAccount({ id: String(accountId) });
  if (!account) return null;
  if (account.loginId) return account.loginId;
  if (!account.selfPatientId) return null;

  const ids = (await personRecordIds(account.selfPatientId)).map(String);
  const records = (await Promise.all(ids.map((id) => getFamilyRecord(id)))).filter((r) => r !== null);
  const self = records.find((r) => r._id === account.selfPatientId) ?? records[0];
  if (!self) return null;

  const order = [
    ...(preferTenantId ? [String(preferTenantId).toLowerCase()] : []),
    ...self.tenantIds,
    ...records.flatMap((r) => r.tenantIds),
  ].filter((id, i, all) => isHexId(id) && all.indexOf(id) === i);
  if (!order.length) return null;
  const codes = await tenantLocationCodes(order);
  const code = order.map((id) => codes.get(id)).find(Boolean);
  const base = baseLoginId(code, self);
  if (!base) return null;

  // The unique index settles a race between two people with the same parts: retry with the next.
  for (let attempt = 0; attempt < 5; attempt++) {
    const loginId = nextFreeLoginId(base, await emcrLoginIdsLike(base));
    if (!loginId) return null;
    try {
      if (await setEmcrLoginIdIfNone(account._id, loginId)) return loginId;
      return (await findEmcrAccount({ id: account._id }))?.loginId ?? null;
    } catch (error) {
      if (pgError(error)?.code !== UNIQUE_VIOLATION) throw error;
    }
  }
  return null;
}
