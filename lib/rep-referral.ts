import 'server-only';
import { randomInt } from 'crypto';
import { isHexId } from '@/lib/db/ids';
import {
  activeRepCodeOf,
  activeRepOptions,
  countReferralUse,
  disableRepCodes,
  getRepRow,
  insertReferralCode,
  linkRepToClinic,
  listReferralCodeRows,
  referralCodeByCode,
  referredClinics,
  repTenantIds,
  setReferralCodeStatusRow,
  setTenantReferralIfNone,
  type ReferralCodeRow,
} from '@/lib/data/reps';

/** 4–24 capitals, digits or hyphens, no hyphen at either end (also a check constraint). */
export const REFERRAL_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{2,22}[A-Z0-9]$/;

/**
 * Rep referral codes: a rep (Rep app) or a platform admin (console) makes a code, the rep shares
 * it or its signup link, and a clinic that enters it, at registration or later on its billing
 * page, gets the rep added to its representatives (MedicalRepresentative.tenantIds). That is what
 * lets the clinic ask the rep to sponsor its plan (lib/clinic-sponsorship.ts).
 */

// No 0/O or 1/I/L: codes are read aloud and typed from printed cards.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function normalizeReferralCode(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const code = input.trim().toUpperCase().replace(/\s+/g, '');
  return REFERRAL_CODE_PATTERN.test(code) ? code : null;
}

export function newRepCode(): string {
  let s = 'REP-';
  for (let i = 0; i < 6; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

/** The clinic signup link that carries the code. */
export function referralLink(code: string): string {
  const base = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_BASE_URL || 'http://localhost:3000';
  const url = new URL('/tenant-onboard', base);
  url.searchParams.set('ref', code);
  return url.toString();
}

const repName = (r: { firstName?: string; lastName?: string }) => `${r.firstName ?? ''} ${r.lastName ?? ''}`.trim();

export type ReferralLookup =
  | { ok: true; codeId: string; code: string; repId: string; rep: { name: string; company: string | null } }
  | { ok: false; error: string };

const NOT_VALID = 'That code isn’t valid. Check it with your rep.';

/** Whether a code can be used right now, and whose it is. */
export async function lookupReferralCode(input: unknown): Promise<ReferralLookup> {
  const code = normalizeReferralCode(input);
  if (!code) return { ok: false, error: NOT_VALID };
  const doc = await referralCodeByCode(code);
  if (!doc || doc.status !== 'active') return { ok: false, error: NOT_VALID };
  if (doc.expiresAt && doc.expiresAt.getTime() <= Date.now()) return { ok: false, error: 'That code has expired.' };
  if (doc.maxUses && doc.uses >= doc.maxUses) return { ok: false, error: 'That code has been used up.' };
  const rep = await getRepRow(doc.repId);
  // Only reps who can actually work with clinics (activated, not on leave or off).
  if (!rep || rep.status !== 'active' || !rep.isActivated) return { ok: false, error: NOT_VALID };
  return { ok: true, codeId: doc.id, code, repId: doc.repId, rep: { name: repName(rep), company: rep.company || null } };
}

export type RedeemResult =
  | { ok: true; rep: { name: string; company: string | null }; alreadyLinked: boolean }
  | { ok: false; error: string };

/**
 * Link the code's rep to the clinic. A rep already linked is not counted again; a code that
 * reached its limit in the meantime is refused. The first code a clinic uses is kept on the
 * tenant (Tenant.referral) as who referred it.
 */
export async function redeemReferralCode(tenantId: string | { toString(): string }, input: unknown): Promise<RedeemResult> {
  const found = await lookupReferralCode(input);
  if (!found.ok) return found;
  const tid = String(tenantId).toLowerCase();
  if (!isHexId(tid)) return { ok: false, error: NOT_VALID };

  const already = ((await repTenantIds([found.repId])).get(found.repId) ?? []).includes(tid);
  if (already) return { ok: true, rep: found.rep, alreadyLinked: true };

  if (!(await countReferralUse(found.codeId))) return { ok: false, error: 'That code has been used up.' };

  await linkRepToClinic(found.repId, tid);
  await setTenantReferralIfNone(tid, { codeId: found.codeId, code: found.code, repId: found.repId, at: new Date() });
  return { ok: true, rep: found.rep, alreadyLinked: false };
}

// ---------------------------------------------------------------------------------------------
// Rep side

export interface RepReferralView {
  code: string;
  link: string;
  /** Clinics that registered or linked with any of the rep's codes, newest first. */
  clinics: { name: string; joinedOn: string }[];
  total: number;
}

async function activeRepCode(repId: string): Promise<ReferralCodeRow> {
  const existing = await activeRepCodeOf(repId);
  if (existing) return existing;
  for (let attempt = 0; attempt < 5; attempt++) {
    const made = await insertReferralCode({ code: newRepCode(), repId, source: 'rep', createdBy: 'rep' });
    if (made) return made;
    // Another request made the rep's code first, or (rarely) the random code was taken.
    const raced = await activeRepCodeOf(repId);
    if (raced) return raced;
  }
  throw new Error('Could not make a referral code');
}

export async function repReferralView(repId: string | { toString(): string }, opts: { regenerate?: boolean } = {}): Promise<RepReferralView> {
  const id = String(repId).toLowerCase();
  if (opts.regenerate) await disableRepCodes(id);
  const doc = await activeRepCode(id);
  // Newest referral first, as the app lists them (joinedOn): a clinic can link the code long after
  // signing up.
  const { clinics, total } = await referredClinics(id, 50);
  return {
    code: doc.code,
    link: referralLink(doc.code),
    clinics: clinics.map((t) => ({ name: t.displayName || t.name, joinedOn: new Date(t.at ?? Date.now()).toISOString() })),
    total,
  };
}

// ---------------------------------------------------------------------------------------------
// Platform console

export interface PlatformReferralRow {
  id: string;
  code: string;
  link: string;
  source: 'rep' | 'platform';
  status: 'active' | 'disabled';
  label: string | null;
  rep: { id: string; name: string; email: string; company: string | null };
  uses: number;
  maxUses: number | null;
  expiresAt: string | null;
  expired: boolean;
  createdBy: string;
  createdAt: string;
}

export async function listReferralCodes(limit = 200): Promise<PlatformReferralRow[]> {
  const rows = await listReferralCodeRows(limit);
  const now = Date.now();
  return rows.map(({ code: r, rep }) => ({
    id: r.id,
    code: r.code,
    link: referralLink(r.code),
    source: r.source,
    status: r.status,
    label: r.label ?? null,
    rep: { id: r.repId, name: rep ? repName(rep) : 'Removed rep', email: rep?.email ?? '', company: rep?.company || null },
    uses: r.uses,
    maxUses: r.maxUses ?? null,
    expiresAt: r.expiresAt ? new Date(r.expiresAt).toISOString() : null,
    expired: !!r.expiresAt && new Date(r.expiresAt).getTime() <= now,
    createdBy: r.createdBy,
    createdAt: new Date(r.createdAt).toISOString(),
  }));
}

/** Activated reps a platform code can be made for. */
export async function referralRepOptions(): Promise<{ id: string; label: string }[]> {
  const reps = await activeRepOptions();
  return reps.map((r) => ({ id: r.id, label: `${repName(r)}${r.company ? ` (${r.company})` : ''} · ${r.email}` }));
}

export type CreateCodeResult = { ok: true; id: string; code: string } | { ok: false; error: string; status: number };

export async function createPlatformCode(opts: {
  repId: string;
  code?: string;
  label?: string;
  maxUses?: number;
  expiresAt?: Date;
  createdBy: string;
}): Promise<CreateCodeResult> {
  const rep = await getRepRow(opts.repId);
  if (!rep) return { ok: false, error: 'Representative not found', status: 404 };
  if (rep.status !== 'active' || !rep.isActivated) return { ok: false, error: 'This rep isn’t active yet, so clinics couldn’t use the code.', status: 400 };
  const wanted = opts.code ? normalizeReferralCode(opts.code) : null;
  if (opts.code && !wanted) return { ok: false, error: 'Use 4–24 letters, digits or hyphens.', status: 400 };
  for (let attempt = 0; attempt < (wanted ? 1 : 5); attempt++) {
    const doc = await insertReferralCode({
      code: wanted ?? newRepCode(),
      repId: rep.id,
      source: 'platform',
      label: opts.label,
      maxUses: opts.maxUses,
      expiresAt: opts.expiresAt,
      createdBy: opts.createdBy,
    });
    if (doc) return { ok: true, id: doc.id, code: doc.code };
    if (wanted) return { ok: false, error: 'That code is already taken.', status: 409 };
  }
  return { ok: false, error: 'Could not make a code. Try again.', status: 500 };
}

/** Turn a code off or on. Null when it's gone, or re-enabling an old personal code while the rep has a newer active one. */
export async function setReferralCodeStatus(id: string, status: 'active' | 'disabled'): Promise<(ReferralCodeRow & { _id: string }) | null> {
  const row = await setReferralCodeStatusRow(id, status);
  return row ? { ...row, _id: row.id } : null;
}
