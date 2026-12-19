import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { patientGuardians, patients, patientTenants, tenants } from '@/lib/db/schema';
import {
  addClinicGuardian,
  addPhoneDependent,
  familyAccess,
  findFamilySuggestions,
  guardianRecordIds,
  listDependents,
  personRecordIds,
  removeDependent,
} from '@/lib/patient-family';
import { linkedRecords } from '@/app/api/patients/me/_lib/linked-records';
import { resetDb } from './db';

const db = () => getDb();
const PHONE = '09171234567';

async function tenant(name: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name, subdomain: name, displayName: `${name} clinic` });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName: 'Ana',
    lastName: 'Cruz',
    dateOfBirth: new Date('1985-05-01T00:00:00Z'),
    sex: 'female',
    phone: PHONE,
    ...extra,
  });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

const child = (clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) =>
  patient(clinics, { firstName: 'Ben', lastName: 'Cruz', dateOfBirth: new Date('2016-03-02T00:00:00Z'), sex: 'male', ...extra });

const link = (patientId: string, guardianPatientId: string, extra: Partial<typeof patientGuardians.$inferInsert> = {}) =>
  db().insert(patientGuardians).values({ patientId, guardianPatientId, source: 'phone', ...extra });

const linksOn = (patientId: string) =>
  db().select().from(patientGuardians).where(eq(patientGuardians.patientId, patientId)).orderBy(asc(patientGuardians.addedAt));

beforeEach(resetDb);
afterAll(closeDb);

describe('person records', () => {
  it('a record alone, or with its active login-group records, as hex strings', async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const alone = await patient([a]);
    expect((await personRecordIds(alone)).map(String)).toEqual([alone]);

    const group = newId();
    const self = await patient([a], { accountId: group });
    const other = await patient([b], { accountId: group });
    await patient([b], { accountId: group, active: false });
    const ids = await personRecordIds(self);
    expect(ids.map(String)).toEqual([self, other]);
    expect(typeof ids[0]).toBe('string');

    const linked = await linkedRecords({ _id: self, accountId: group, tenantIds: [a] });
    expect(linked.tenantIds.map(String)).toEqual([a, b]);
    expect(await personRecordIds(newId())).toEqual([]);
  });
});

describe('familyAccess', () => {
  it('a phone link opens everything; a staff link only its clinic; a lapsed link nothing', async () => {
    const a = await tenant('a');
    const guardian = await patient([a]);
    const kid = await child([a]);
    await link(kid, guardian);
    expect(await familyAccess(guardian, kid)).toEqual({});

    const elder = await patient([a], { firstName: 'Lola', dateOfBirth: new Date('1940-01-01') });
    await link(elder, guardian, { source: 'clinic', tenantId: a });
    expect(await familyAccess(guardian, elder)).toEqual({ tid: a });

    const grown = await patient([a], { firstName: 'Cara', dateOfBirth: new Date('2000-01-01') });
    await link(grown, guardian);
    expect(await familyAccess(guardian, grown)).toBeNull();

    // A legacy staff link without a clinic counts at the record's home clinic.
    const legacy = await patient([a], { firstName: 'Dan', dateOfBirth: new Date('1945-01-01') });
    await link(legacy, guardian, { source: 'clinic' });
    expect(await familyAccess(guardian, legacy)).toEqual({ tid: a });

    expect(await familyAccess(guardian, guardian)).toBeNull();
  });

  it('a link on another record of the dependent, or from another record of the guardian, counts', async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const gGroup = newId();
    const guardianAtA = await patient([a], { accountId: gGroup });
    const guardianAtB = await patient([b], { accountId: gGroup });
    const kGroup = newId();
    const kidAtA = await child([a], { accountId: kGroup });
    const kidAtB = await child([b], { accountId: kGroup });
    await link(kidAtB, guardianAtB);
    expect(await familyAccess(guardianAtA, kidAtA)).toEqual({});

    await db().update(patients).set({ active: false }).where(eq(patients.id, kidAtA));
    expect(await familyAccess(guardianAtB, kidAtA)).toBeNull();
  });
});

describe('the family list and suggestions', () => {
  it('lists one entry per person, prefers a staff link, and honours the clinic scope', async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const guardian = await patient([a]);
    const kGroup = newId();
    const kidAtA = await child([a], { accountId: kGroup });
    const kidAtB = await child([b], { accountId: kGroup });
    await link(kidAtA, guardian);
    await link(kidAtB, guardian, { source: 'clinic', tenantId: b, relationship: 'child' });
    const lapsed = await patient([a], { firstName: 'Cara', dateOfBirth: new Date('2000-01-01') });
    await link(lapsed, guardian);

    const all = await listDependents([guardian]);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ firstName: 'Ben', source: 'clinic', relationship: 'child', dateOfBirth: '2016-03-02', accessEndsAt: null });
    expect(all[0].clinics.sort()).toEqual(['a clinic', 'b clinic']);
    expect(all[0].recordIds).toHaveLength(2);
    expect(all[0].recordIds).toContain(all[0].id);

    const atA = await listDependents([guardian], undefined, { tenantId: a });
    expect(atA).toMatchObject([{ id: kidAtA, source: 'phone', accessEndsAt: '2034-03-02', clinics: ['a clinic'] }]);
  });

  it('suggests minors on the own number, folds clinics, and adding one links the records and the guardian', async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const guardian = await patient([a]);
    const kidAtA = await child([a]);
    const kidAtB = await child([b], { phone: '+639171234567' });
    await child([a], { selfRegistered: true, firstName: 'Self' });
    await patient([a], { firstName: 'Adult', dateOfBirth: new Date('1999-01-01') });
    await child([a], { firstName: 'Other', phone: '09999999999' });

    const suggestions = await findFamilySuggestions(guardian);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ firstName: 'Ben', lastInitial: 'C.', birthYear: 2016 });
    expect(suggestions[0].clinics.sort()).toEqual(['a clinic', 'b clinic']);
    expect(await findFamilySuggestions(guardian, undefined, { tenantId: b })).toMatchObject([{ clinics: ['b clinic'] }]);

    const added = await addPhoneDependent(guardian, suggestions[0].key, undefined);
    expect([kidAtA, kidAtB]).toContain(added);
    const [ra, rb] = await Promise.all([kidAtA, kidAtB].map((id) => db().select().from(patients).where(eq(patients.id, id))));
    expect(ra[0].accountId).toBeTruthy();
    expect(rb[0].accountId).toBe(ra[0].accountId);
    expect(await linksOn(kidAtA)).toMatchObject([{ guardianPatientId: guardian, source: 'phone', relationship: 'child', tenantId: null }]);
    expect(await linksOn(kidAtB)).toHaveLength(1);

    expect(await findFamilySuggestions(guardian)).toEqual([]);
    expect(await addPhoneDependent(guardian, 'nope', undefined)).toBeNull();
  });
});

describe('changing links', () => {
  it('staff link replaces the earlier one; staff unlink only touches its clinic', async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const guardian = await patient([a, b]);
    const kGroup = newId();
    const kidAtA = await child([a], { accountId: kGroup });
    const kidAtB = await child([b], { accountId: kGroup });
    await link(kidAtA, guardian);
    await addClinicGuardian({ dependentId: kidAtA, guardianId: guardian, tenantId: a, relationship: 'parent', addedBy: 'not-an-id' });
    expect(await linksOn(kidAtA)).toMatchObject([{ source: 'clinic', tenantId: a, relationship: 'parent', addedById: null }]);
    await link(kidAtB, guardian, { source: 'clinic', tenantId: b });

    expect(await removeDependent([guardian], kidAtA, { tenantId: b })).toBe(true);
    expect(await linksOn(kidAtA)).toHaveLength(1);
    expect(await linksOn(kidAtB)).toHaveLength(0);

    expect(await removeDependent([guardian], kidAtB, { tenantId: b })).toBe(false);
    expect(await removeDependent([guardian], kidAtB)).toBe(true);
    expect(await linksOn(kidAtA)).toHaveLength(0);
    expect(await removeDependent([guardian], 'nope')).toBe(false);
  });
});

describe('guardianRecordIds', () => {
  it("returns the active guardians' sign-in records, staff links only for their clinic", async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const gGroup = newId();
    const phoneGuardian = await patient([a], { accountId: gGroup });
    const phoneGuardianAtB = await patient([b], { accountId: gGroup });
    const staffGuardian = await patient([a], { firstName: 'Staff' });
    const kid = await child([a]);
    await link(kid, phoneGuardian);
    await link(kid, staffGuardian, { source: 'clinic', tenantId: a });

    expect((await guardianRecordIds(kid, a)).map(String).sort()).toEqual([phoneGuardian, phoneGuardianAtB, staffGuardian].sort());
    expect((await guardianRecordIds(kid, b)).map(String).sort()).toEqual([phoneGuardian, phoneGuardianAtB].sort());
    expect(await guardianRecordIds(newId())).toEqual([]);
  });
});
