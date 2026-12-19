import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { emcrAccessRequests, emcrAccountDependents, emcrInvites, patientGuardians, patients, patientTenants, tenants } from '@/lib/db/schema';
import { addEmcrDependents, ensureEmcrAccountByPhone, findEmcrAccount } from '@/lib/data/emcr-accounts';
import {
  approveAdultProfileRequests,
  claimEmcrInstructionsSlot,
  clinicPatientsBornBetween,
  clinicRecordsOnPhone,
  countPendingEmcrRequests,
  decideEmcrRequest,
  getEmcrRequest,
  listEmcrRequests,
  openInviteFor,
  patientContacts,
  releaseEmcrInstructionsSlot,
  upsertAccessRequest,
  upsertAdultProfileRequest,
} from '@/lib/data/emcr-invites';
import { forgetAccountCache } from '@/lib/emcr/account';
import { claimProfile } from '@/lib/emcr/claim';
import { findUsableInvite, invitePreview, issueInvite, redeemInvite, revokeInvites } from '@/lib/emcr/invite';
import { resetDb } from './db';

const db = () => getDb();
const PHONE = '+639171234567';
const LOCAL = '09171234567';
const NOW = new Date('2026-10-21T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

let clinicA: string;
let clinicB: string;

async function tenant(name: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name, subdomain: name, displayName: `${name} clinic` });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName: 'Maria',
    lastName: 'Santos',
    dateOfBirth: new Date('1990-03-04T00:00:00Z'),
    sex: 'female',
    phone: LOCAL,
    ...extra,
  });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

const child = (clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) =>
  patient(clinics, { firstName: 'Juan', dateOfBirth: new Date('2016-06-01T00:00:00Z'), sex: 'male', ...extra });

const dependentsOf = (accountId: string) =>
  db().select().from(emcrAccountDependents).where(eq(emcrAccountDependents.accountId, accountId)).orderBy(asc(emcrAccountDependents.position));
const guardiansOf = (patientId: string) => db().select().from(patientGuardians).where(eq(patientGuardians.patientId, patientId));
const requests = () => db().select().from(emcrAccessRequests).orderBy(asc(emcrAccessRequests.createdAt));

beforeEach(async () => {
  await resetDb();
  forgetAccountCache();
  clinicA = await tenant('north');
  clinicB = await tenant('south');
});
afterAll(closeDb);

describe('invites', () => {
  it('issues one usable invite per patient and clinic, with its extra records', async () => {
    const kid = await child([clinicA]);
    const sibling = await child([clinicA], { firstName: 'Ana' });
    const first = await issueInvite({ tenantId: clinicA, patientId: kid, mode: 'guardian', phone: PHONE, channel: 'print', relationship: 'child' });
    const second = await issueInvite({
      tenantId: clinicA,
      patientId: kid,
      mode: 'guardian',
      phone: PHONE,
      channel: 'sms',
      relationship: 'child',
      dependentIds: [sibling],
    });

    expect(await findUsableInvite(first.code)).toEqual({ ok: false, reason: 'invalid' }); // revoked by the second
    const found = await findUsableInvite(second.code);
    expect(found).toMatchObject({ ok: true, invite: { tenantId: clinicA, patientId: kid, mode: 'guardian', dependentIds: [sibling], relationship: 'child', phone: PHONE } });
    expect(await openInviteFor(clinicA, kid)).toMatchObject({ mode: 'guardian', channel: 'sms', phone: PHONE });

    if (!found.ok) throw new Error('unreachable');
    expect(await invitePreview(found.invite)).toMatchObject({ clinicName: 'north clinic', mode: 'guardian', people: ['Juan S.', 'Ana S.'] });

    expect(await revokeInvites(clinicA, kid)).toBe(1);
    expect(await openInviteFor(clinicA, kid)).toBeNull();
    expect(await revokeInvites(clinicA, kid)).toBe(0);
  });

  it('reports expired invites, and spends an invite once even when redeemed twice at once', async () => {
    const kid = await child([clinicA]);
    const { code } = await issueInvite({ tenantId: clinicA, patientId: kid, mode: 'guardian', phone: PHONE, channel: 'print' });
    expect(await findUsableInvite(code, new Date(Date.now() + 15 * DAY))).toEqual({ ok: false, reason: 'expired' });

    const found = await findUsableInvite(code);
    if (!found.ok) throw new Error('unreachable');
    const account = await ensureEmcrAccountByPhone(PHONE);
    const results = await Promise.all([redeemInvite(found.invite, account), redeemInvite(found.invite, account)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, reason: 'used' });
    expect(await findUsableInvite(code)).toEqual({ ok: false, reason: 'used' });
    const [row] = await db().select().from(emcrInvites);
    expect(row.usedByAccountId).toBe(account._id);
    expect(await dependentsOf(account._id)).toHaveLength(1);
  });

  it('a guardian invite without the holder’s own record adds clinic dependents, once each', async () => {
    const kid = await child([clinicA]);
    const sibling = await child([clinicA], { firstName: 'Ana' });
    const elsewhere = await child([clinicB], { firstName: 'Pedro' });
    const account = await ensureEmcrAccountByPhone(PHONE);
    await addEmcrDependents(account._id, [{ patientId: kid, source: 'phone_dob' }]);

    const { code } = await issueInvite({
      tenantId: clinicA,
      patientId: kid,
      mode: 'guardian',
      phone: PHONE,
      channel: 'print',
      relationship: 'child',
      dependentIds: [sibling, elsewhere],
    });
    const found = await findUsableInvite(code);
    if (!found.ok) throw new Error('unreachable');
    expect(await redeemInvite(found.invite, (await findEmcrAccount({ id: account._id }))!)).toEqual({ ok: true, accountId: account._id });

    // The kid was already listed; the record at another clinic is not this invite's to give.
    expect((await dependentsOf(account._id)).map((d) => [d.patientId, d.source, d.tenantId, d.position])).toEqual([
      [kid, 'phone_dob', null, 0],
      [sibling, 'clinic', clinicA, 1],
    ]);
  });

  it('a guardian invite for a holder with a record links on the child’s record at this clinic', async () => {
    await db().update(tenants).set({ locationCode: 'qc01' }).where(eq(tenants.id, clinicA));
    const parent = await patient([clinicA]);
    const kid = await child([clinicA]);
    const account = await ensureEmcrAccountByPhone(PHONE);
    const { code } = await issueInvite({ tenantId: clinicA, patientId: parent, mode: 'self', phone: PHONE, channel: 'print' });
    const selfInvite = await findUsableInvite(code);
    if (!selfInvite.ok) throw new Error('unreachable');
    expect(await redeemInvite(selfInvite.invite, account)).toMatchObject({ ok: true });
    const holder = (await findEmcrAccount({ id: account._id }))!;
    expect(holder.selfPatientId).toBe(parent);
    expect(holder.loginId).toMatch(/^qc01/i);

    const guardian = await issueInvite({ tenantId: clinicA, patientId: kid, mode: 'guardian', phone: PHONE, channel: 'print', relationship: 'child' });
    const guardianInvite = await findUsableInvite(guardian.code);
    if (!guardianInvite.ok) throw new Error('unreachable');
    expect(await redeemInvite(guardianInvite.invite, holder)).toMatchObject({ ok: true });
    expect((await guardiansOf(kid)).map((g) => [g.guardianPatientId, g.source, g.tenantId, g.relationship])).toEqual([[parent, 'clinic', clinicA, 'child']]);
    expect(await dependentsOf(account._id)).toEqual([]);
  });

  it('a self invite refuses once the clinic changed the record’s phone', async () => {
    const parent = await patient([clinicA]);
    const { code } = await issueInvite({ tenantId: clinicA, patientId: parent, mode: 'self', phone: PHONE, channel: 'print' });
    await db().update(patients).set({ phone: '09189999999' }).where(eq(patients.id, parent));
    const found = await findUsableInvite(code);
    if (!found.ok) throw new Error('unreachable');
    expect(await redeemInvite(found.invite, await ensureEmcrAccountByPhone(PHONE))).toEqual({ ok: false, reason: 'record_changed' });
    expect(await findUsableInvite(code)).toMatchObject({ ok: true }); // not spent
  });
});

describe('claiming records', () => {
  it('links your own record and refuses a second "self"', async () => {
    const parent = await patient([clinicA]);
    const account = await ensureEmcrAccountByPhone(PHONE);
    const claim = (firstName: string, dateOfBirth: string) =>
      claimProfile({ accountId: account._id, phone: PHONE, relation: 'self', firstName, dateOfBirth, now: NOW });
    expect(await claim('Maria', '1990-03-05')).toEqual({ status: 'no_match' });
    expect(await claim('maria', '1990-03-04')).toEqual({ status: 'linked', relation: 'self', patientId: parent });
    expect((await findEmcrAccount({ id: account._id }))?.selfPatientId).toBe(parent);
    expect(await claim('Maria', '1990-03-04')).toEqual({ status: 'already_linked', relation: 'self', patientId: parent });
  });

  it('adds a minor to a guardian-only account once, and on the child’s record when the holder has one', async () => {
    const kid = await child([clinicA]);
    await child([clinicB]); // the same child at another clinic
    const account = await ensureEmcrAccountByPhone(PHONE);
    const claim = () =>
      claimProfile({ accountId: account._id, phone: PHONE, relation: 'other', firstName: 'Juan', dateOfBirth: '2016-06-01', relationship: 'child', now: NOW });

    expect(await claim()).toMatchObject({ status: 'linked', relation: 'other' });
    // Two records of one person (same own phone) are joined into one login group.
    const groups = await db().select({ id: patients.id, accountId: patients.accountId }).from(patients).where(eq(patients.firstName, 'Juan'));
    expect(new Set(groups.map((g) => g.accountId)).size).toBe(1);
    expect(groups[0].accountId).not.toBeNull();
    expect(await dependentsOf(account._id)).toHaveLength(1);
    expect((await claim()).status).toBe('already_linked');
    expect(await dependentsOf(account._id)).toHaveLength(1);

    const holderAccount = await ensureEmcrAccountByPhone('+639180000000');
    const holder = await patient([clinicA], { phone: '09180000000', firstName: 'Rosa' });
    await db().update(patients).set({ contactsPhone: '09180000000' }).where(eq(patients.id, kid));
    await claimProfile({ accountId: holderAccount._id, phone: '+639180000000', relation: 'self', firstName: 'Rosa', dateOfBirth: '1990-03-04', now: NOW });
    // The number is only the kid's contact number: the link covers that record's clinic only.
    expect(
      await claimProfile({ accountId: holderAccount._id, phone: '+639180000000', relation: 'other', firstName: 'Juan', dateOfBirth: '2016-06-01', now: NOW })
    ).toMatchObject({ status: 'linked' });
    expect((await guardiansOf(kid)).map((g) => [g.guardianPatientId, g.source, g.tenantId])).toEqual([[holder, 'phone', clinicA]]);
  });

  it('sends an adult to each clinic as one pending request per clinic, however often asked', async () => {
    const grandma = await patient([clinicA, clinicB], { firstName: 'Lourdes', phone: '09990000000', contactsPhone: LOCAL, dateOfBirth: new Date('1950-01-01T00:00:00Z') });
    const account = await ensureEmcrAccountByPhone(PHONE);
    const ask = (relationship: string) =>
      claimProfile({ accountId: account._id, phone: PHONE, relation: 'other', firstName: 'Lourdes', dateOfBirth: '1950-01-01', relationship, now: NOW });

    expect(await ask('grandparent')).toEqual({ status: 'pending_approval', clinics: 2 });
    await Promise.all([ask('parent'), ask('parent')]);
    const rows = await requests();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.tenantId, r.kind, r.patientId, r.relationship, r.contactPhone, r.status]).sort()).toEqual(
      [
        [clinicA, 'adult_profile', grandma, 'parent', PHONE, 'pending'],
        [clinicB, 'adult_profile', grandma, 'parent', PHONE, 'pending'],
      ].sort()
    );
    expect(await dependentsOf(account._id)).toEqual([]);
  });
});

describe('access requests', () => {
  const base = () => ({ tenantId: clinicA, firstName: 'Maria', lastName: 'Santos', dateOfBirth: new Date('1990-03-04T00:00:00Z') });

  it('keeps the first callback contact, fills in the record later, and stays one row under parallel requests', async () => {
    await Promise.all([
      upsertAccessRequest({ ...base(), contactPhone: '+639170000001', contactEmail: 'first@example.com' }),
      upsertAccessRequest({ ...base(), contactPhone: '+639170000001', contactEmail: 'first@example.com' }),
    ]);
    const id = await patient([clinicA]);
    await upsertAccessRequest({ ...base(), contactPhone: '+639179999999', contactEmail: 'attacker@example.com', patientId: id });
    const rows = await requests();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'access', contactPhone: '+639170000001', contactEmail: 'first@example.com', patientId: id, status: 'pending' });
  });

  it('lists, counts, decides once, and approves an account’s duplicates at that clinic only', async () => {
    const lourdes = await patient([clinicA, clinicB], { firstName: 'Lourdes' });
    const account = await ensureEmcrAccountByPhone(PHONE);
    const dob = new Date('1950-01-01T00:00:00Z');
    await upsertAdultProfileRequest({ tenantId: clinicA, accountId: account._id, patientId: lourdes, relationship: 'parent', firstName: 'Lourdes', dateOfBirth: dob });
    await upsertAdultProfileRequest({ tenantId: clinicB, accountId: account._id, patientId: lourdes, relationship: 'parent', firstName: 'Lourdes', dateOfBirth: dob });
    await upsertAccessRequest(base());

    expect(await countPendingEmcrRequests(clinicA)).toBe(2);
    const pending = await listEmcrRequests(clinicA, 'pending', 10);
    expect(pending.map((r) => r.kind)).toEqual(['adult_profile', 'access']);
    expect(await getEmcrRequest(clinicB, pending[1].id)).toBeNull();

    const decision = { decidedById: null, decidedAt: NOW, note: 'not ours' };
    expect(await decideEmcrRequest(pending[1].id, 'rejected', decision)).toBe(true);
    expect(await decideEmcrRequest(pending[1].id, 'approved', decision)).toBe(false);
    expect(await getEmcrRequest(clinicA, pending[1].id)).toMatchObject({ status: 'rejected', note: 'not ours', decidedAt: NOW });

    const adult = pending[0];
    expect(
      await approveAdultProfileRequests(
        { requestId: adult.id, accountId: account._id, tenantId: clinicA, patientId: lourdes, firstName: 'Lourdes', dateOfBirth: dob },
        { decidedById: null, decidedAt: NOW }
      )
    ).toBe(1);
    expect(await countPendingEmcrRequests(clinicA)).toBe(0);
    expect(await countPendingEmcrRequests(clinicB)).toBe(1);
    expect((await listEmcrRequests(clinicA, 'approved', 10)).map((r) => r.id)).toEqual([adult.id]);
  });

  it('allows one set of sign-in instructions per patient per day', async () => {
    const id = await patient([clinicA]);
    const claims = await Promise.all([claimEmcrInstructionsSlot(id, DAY, NOW), claimEmcrInstructionsSlot(id, DAY, NOW)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await claimEmcrInstructionsSlot(id, DAY, new Date(NOW.getTime() + DAY - 1000))).toBe(false);
    expect(await claimEmcrInstructionsSlot(id, DAY, new Date(NOW.getTime() + DAY + 1000))).toBe(true);
    await releaseEmcrInstructionsSlot(id);
    expect(await claimEmcrInstructionsSlot(id, DAY, NOW)).toBe(true);
  });
});

describe('patient lookups', () => {
  it('scope to the clinic and to active records', async () => {
    const here = await patient([clinicA]);
    const there = await patient([clinicB]);
    const inactive = await patient([clinicA], { active: false });
    expect((await patientContacts([here, there, inactive], { tenantId: clinicA })).map((p) => p._id).sort()).toEqual([here, inactive].sort());
    expect((await patientContacts([here, there, inactive], { tenantId: clinicA, activeOnly: true })).map((p) => p._id)).toEqual([here]);

    const sibling = await child([clinicA]);
    expect((await clinicRecordsOnPhone(clinicA, [LOCAL, PHONE], here, 20)).map((p) => p._id)).toEqual([sibling]);

    const born = await clinicPatientsBornBetween(clinicA, new Date('1990-03-03T10:00:00Z'), new Date('1990-03-05T14:00:00Z'), 200);
    expect(born.map((p) => p._id)).toEqual([here]);
  });

  it('replacing a dependent link keeps one per patient', async () => {
    const kid = await child([clinicA]);
    const account = await ensureEmcrAccountByPhone(PHONE);
    await addEmcrDependents(account._id, [{ patientId: kid, source: 'phone_dob' }]);
    expect(await addEmcrDependents(account._id, [{ patientId: kid, source: 'clinic', tenantId: clinicA, relationship: 'child' }], { replace: true })).toBe(1);
    expect((await dependentsOf(account._id)).map((d) => [d.patientId, d.source, d.tenantId])).toEqual([[kid, 'clinic', clinicA]]);
  });
});
