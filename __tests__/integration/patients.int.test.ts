import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { pgError } from '@/lib/db/errors';
import {
  patientAttachments,
  patientGuardians,
  patientPreExistingConditions,
  patients,
  patientTenants,
  tenants,
  visits,
} from '@/lib/db/schema';
import {
  broadcastAudience,
  countClinicPatients,
  createClinicPatient,
  getClinicPatient,
  listClinicPatients,
  PatientInputError,
  removeClinicPatient,
  updateClinicPatient,
} from '@/lib/data/patients';
import { nextPatientCode } from '@/lib/patient-schema';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain, displayName: `${subdomain} clinic` });
  return id;
}

/** A patient row straight into the tables, linked to the given clinics in order. */
async function seedPatient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName: 'Ana',
    lastName: 'Reyes',
    dateOfBirth: new Date('1990-05-01T00:00:00Z'),
    sex: 'female',
    phone: '09171234567',
    ...extra,
  });
  if (clinics.length) {
    await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  }
  return id;
}

const base = {
  firstName: 'Juan',
  middleName: 'Santos',
  lastName: 'Dela Cruz',
  suffix: 'Jr.',
  dateOfBirth: '1985-02-03',
  sex: 'male',
  phone: '0917 555 1234',
};

beforeEach(resetDb);
afterAll(closeDb);

describe('patient codes', () => {
  it('continue after the highest CLINIC-n code when the counter is new', async () => {
    await seedPatient([], { patientCode: 'CLINIC-0041' });
    await seedPatient([], { patientCode: 'LEGACY-9999' });
    expect(await nextPatientCode()).toBe('CLINIC-0042');
    expect(await nextPatientCode()).toBe('CLINIC-0043');
  });
});

describe('registering a patient', () => {
  it('creates the record, the home-clinic link and the conditions, in the API shape', async () => {
    const t = await tenant('reg');
    const p = await createClinicPatient(t, {
      ...base,
      email: 'juan@x.dev',
      address: { street: '1 Rizal St', city: 'Cebu' },
      contacts: { email: 'Alt@X.dev' },
      identifiers: { philHealth: '12-3456', other: { tin: '999' } },
      emergencyContact: { name: 'Maria', relationship: 'wife' },
      socialHistory: { smoker: 'never' },
      allergies: ['penicillin', { substance: 'peanut', reaction: 'hives', severity: 'mild' }],
      immunizations: [{ name: 'BCG', date: '1985-03-01' }],
      preExistingConditions: [{ condition: 'Asthma', diagnosisDate: '2000-01-01' }, { condition: 'Hypertension', status: 'chronic' }],
      tags: ['senior'],
      segmentFlags: { isVIP: true },
    });
    expect(p).toMatchObject({
      _id: expect.any(String),
      id: p._id,
      patientCode: 'CLINIC-0001',
      fullName: 'Juan Santos Dela Cruz Jr.',
      dateOfBirth: new Date('1985-02-03'),
      address: { street: '1 Rizal St', city: 'Cebu' },
      contacts: { email: 'alt@x.dev' },
      identifiers: { philHealth: '12-3456', other: { tin: '999' } },
      socialHistory: { smoker: 'never', alcohol: 'unknown', drugs: 'unknown' },
      immunizations: [{ name: 'BCG', date: '1985-03-01T00:00:00.000Z' }],
      tenantIds: [t],
      tags: ['senior'],
      active: true,
      medicalHistory: '',
      attachments: [],
    });
    expect(p.segmentFlags).toEqual({
      isVIP: true, isHighRisk: false, isHighUtilizer: false, hasRecurringNoShow: false,
      isPendingVerification: false, hasOutstandingBalance: false,
    });
    expect(p.allergies).toEqual(['penicillin', { substance: 'peanut', reaction: 'hives', severity: 'mild' }]);
    expect((p.preExistingConditions as any[]).map((c) => [c.condition, c.status])).toEqual([['Asthma', 'active'], ['Hypertension', 'chronic']]);
    // Never sent: sign-in secrets, the photo, unset fields.
    for (const key of ['password', 'otp', 'profileImage', 'revokedSessions', 'loginQrTokenHash', 'readNotificationIds', 'civilStatus', 'guardians']) {
      expect(p).not.toHaveProperty(key);
    }
    expect(await countClinicPatients(t)).toBe(1);
  });

  it('skips a code a legacy record already holds', async () => {
    const t = await tenant('skip');
    await seedPatient([], { patientCode: 'CLINIC-0005' });
    await nextPatientCode(); // CLINIC-0006: the counter now exists
    await seedPatient([], { patientCode: 'CLINIC-0007' }); // written by something that bypassed it
    const p = await createClinicPatient(t, base);
    expect(p.patientCode).toBe('CLINIC-0008');
  });

  it('refuses a birth date that is not a date', async () => {
    const t = await tenant('bad');
    await expect(createClinicPatient(t, { ...base, dateOfBirth: 'soon' })).rejects.toBeInstanceOf(PatientInputError);
    expect(await countClinicPatients(t)).toBe(0);
  });
});

describe('reading a patient', () => {
  it("is limited to the clinic's patients and its own files, without their contents", async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const id = await seedPatient([a, b]);
    await db().insert(patientAttachments).values([
      { id: newId(), patientId: id, position: 0, filename: 'ours.pdf', url: 'data:x', size: 10, tenantId: a },
      { id: newId(), patientId: id, position: 1, filename: 'theirs.pdf', url: 'data:y', tenantId: b },
      { id: newId(), patientId: id, position: 2, filename: 'unstamped.pdf', url: 'data:z' },
    ]);
    const other = await tenant('c');
    expect(await getClinicPatient(other, id)).toBeNull();

    const p = (await getClinicPatient(a, id))!;
    expect(p.tenantIds).toEqual([a, b]);
    expect(p.attachments).toEqual([expect.objectContaining({ _id: expect.any(String), filename: 'ours.pdf', size: 10, tenantId: a })]);
    expect((p.attachments as any[])[0]).not.toHaveProperty('url');
  });
});

describe('listing patients', () => {
  it('filters, searches with wildcards taken literally, sorts and pages', async () => {
    const t = await tenant('list');
    const other = await tenant('other');
    await seedPatient([t], { firstName: 'Bea', lastName: 'Zamora', phone: '09171112222', tags: ['vip'], segmentIsHighRisk: true, addressCity: 'Davao' });
    await seedPatient([t], { firstName: 'Carlo', lastName: 'Abad', sex: 'male', phone: '09183334444', email: 'c_a@x.dev' });
    await seedPatient([t], { firstName: 'Dina', lastName: 'Abad', active: false, dateOfBirth: new Date('2015-01-01T00:00:00Z') });
    await seedPatient([other], { firstName: 'Bea', lastName: 'Elsewhere' });

    const names = async (q: Record<string, unknown>) =>
      (await listClinicPatients(t, { limit: 50, offset: 0, sortBy: 'name', sortOrder: 'asc', ...q })).rows.map((p) => p.firstName);

    expect(await names({})).toEqual(['Carlo', 'Dina', 'Bea']);
    expect(await names({ search: 'bea' })).toEqual(['Bea']);
    expect(await names({ search: '111 2222' })).toEqual(['Bea']);
    expect(await names({ search: 'c_a' })).toEqual(['Carlo']);
    expect(await names({ search: '%' })).toEqual([]);
    expect(await names({ sex: 'male' })).toEqual(['Carlo']);
    expect(await names({ active: false })).toEqual(['Dina']);
    expect(await names({ tags: ['vip', 'x'] })).toEqual(['Bea']);
    expect(await names({ flags: ['isHighRisk'] })).toEqual(['Bea']);
    expect(await names({ city: 'dav' })).toEqual(['Bea']);
    expect(await names({ bornFrom: new Date('2010-01-01') })).toEqual(['Dina']);
    expect(await names({ bornTo: new Date('2010-01-01') })).toEqual(['Carlo', 'Bea']);

    const page = await listClinicPatients(t, { limit: 2, offset: 2, sortBy: 'name', sortOrder: 'desc' });
    expect(page.total).toBe(3);
    expect(page.rows.map((p) => p.firstName)).toEqual(['Carlo']);
    expect(page.rows[0]).not.toHaveProperty('attachments');
    expect(page.rows[0]).not.toHaveProperty('fullName');
  });
});

describe('editing a patient', () => {
  it('writes grouped fields key by key, clears blank ones and replaces the arrays', async () => {
    const t = await tenant('edit');
    const p = await createClinicPatient(t, {
      ...base,
      address: { street: '1 Rizal St', city: 'Cebu' },
      identifiers: { philHealth: '12-3456', other: { tin: '999' } },
      emergencyContact: { name: 'Maria', relation: 'wife' },
      preExistingConditions: [{ condition: 'Asthma' }],
      segmentFlags: { isVIP: true, isHighRisk: true },
    });
    await db().update(patients).set({ selfRegistered: true, accountId: p._id }).where(eq(patients.id, p._id));

    const after = (await updateClinicPatient(t, p._id, {
      middleName: '',
      address: { city: 'Davao', zipCode: '8000' },
      identifiers: { philHealth: '' },
      emergencyContact: { name: 'Rosa', phone: '0917' },
      socialHistory: { alcohol: 'social' },
      preExistingConditions: [{ condition: 'Diabetes', status: 'chronic' }],
      segmentFlags: { isHighRisk: true },
      medicalHistory: null,
    }, { clearAccountId: true }))!;

    expect(after).not.toHaveProperty('middleName');
    expect(after.fullName).toBe('Juan Dela Cruz Jr.');
    expect(after.address).toEqual({ street: '1 Rizal St', city: 'Davao', zipCode: '8000' });
    expect(after.identifiers).toEqual({ other: { tin: '999' } });
    expect(after.emergencyContact).toEqual({ name: 'Rosa', phone: '0917', relation: 'wife' });
    expect(after.socialHistory).toEqual({ smoker: 'unknown', alcohol: 'social', drugs: 'unknown' });
    expect((after.preExistingConditions as any[]).map((c) => c.condition)).toEqual(['Diabetes']);
    expect(after.segmentFlags).toMatchObject({ isVIP: false, isHighRisk: true });
    expect(after.medicalHistory).toBe('');
    expect(after).not.toHaveProperty('selfRegistered');
    expect(after).not.toHaveProperty('accountId');
    expect(after.patientCode).toBe(p.patientCode);
    expect(await db().select().from(patientPreExistingConditions)).toHaveLength(1);

    // Clearing the emergency contact as a whole.
    expect(await updateClinicPatient(t, p._id, { emergencyContact: null })).not.toHaveProperty('emergencyContact');
  });

  it("refuses another clinic's patient, a bad date and a blank birth date", async () => {
    const t = await tenant('e1');
    const other = await tenant('e2');
    const id = await seedPatient([other]);
    expect(await updateClinicPatient(t, id, { firstName: 'X' })).toBeNull();
    const [row] = await db().select({ firstName: patients.firstName }).from(patients).where(eq(patients.id, id));
    expect(row.firstName).toBe('Ana');

    await expect(updateClinicPatient(other, id, { dateOfBirth: 'nope' })).rejects.toBeInstanceOf(PatientInputError);
    const blank = await updateClinicPatient(other, id, { dateOfBirth: '' }).catch((e) => e);
    expect(pgError(blank)?.code).toBe('23502');
  });
});

describe('removing a patient', () => {
  const links = async (id: string) =>
    (await db().select().from(patientTenants).where(eq(patientTenants.patientId, id)).orderBy(asc(patientTenants.position)))
      .map((l) => [l.tenantId, l.position]);

  it('unlinks a shared record from this clinic only; the next clinic becomes home', async () => {
    const [a, b, c] = [await tenant('ra'), await tenant('rb'), await tenant('rc')];
    const id = await seedPatient([a, b, c], { patientCode: 'CLINIC-0009' });
    const result = await removeClinicPatient(a, id);
    expect(result).toEqual({
      outcome: 'unlinked',
      otherClinics: 2,
      patient: { firstName: 'Ana', lastName: 'Reyes', suffix: null, patientCode: 'CLINIC-0009' },
    });
    expect(await links(id)).toEqual([[b, 0], [c, 1]]);
    expect(await removeClinicPatient(a, id)).toEqual({ outcome: 'none' });
  });

  it('deletes a record only this clinic has, with the family links naming it', async () => {
    const t = await tenant('rd');
    const parent = await seedPatient([t]);
    const child = await seedPatient([t], { firstName: 'Kid' });
    await db().insert(patientGuardians).values({ id: newId(), patientId: child, guardianPatientId: parent, source: 'clinic', tenantId: t });
    expect((await removeClinicPatient(t, parent)).outcome).toBe('deleted');
    expect(await db().select().from(patients).where(eq(patients.id, parent))).toHaveLength(0);
    expect(await db().select().from(patientGuardians)).toHaveLength(0);
    expect(await getClinicPatient(t, child)).not.toBeNull();
  });

  it('keeps a record other records still name', async () => {
    const t = await tenant('re');
    const id = await seedPatient([t]);
    await db().insert(visits).values({ id: newId(), tenantId: t, patientId: id, visitCode: 'V-1' });
    expect((await removeClinicPatient(t, id)).outcome).toBe('in-use');
    expect(await getClinicPatient(t, id)).not.toBeNull();
    expect(await links(id)).toEqual([[t, 0]]);
  });
});

describe('broadcast audience', () => {
  it('takes the clinic’s active patients, filtered by city and insurance', async () => {
    const a = await tenant('alpha');
    const b = await tenant('beta');
    const cebu = await seedPatient([a], { addressCity: 'Cebu City' });
    const insured = await seedPatient([a], { addressCity: 'Manila', identifiersPhilHealth: '12-345678901-2' });
    const otherId = await seedPatient([a], { addressCity: 'Cebu', identifiersOther: { hmo: 'Maxicare' } });
    await seedPatient([a], { addressCity: 'Cebu', active: false });
    await seedPatient([b], { addressCity: 'Cebu' });

    const ids = async (f: { city?: string; hasInsurance?: boolean }, limit = 10) => (await broadcastAudience(a, f, limit)).map((p) => p._id).sort();
    expect(await ids({})).toEqual([cebu, insured, otherId].sort());
    expect(await ids({ city: 'cebu' })).toEqual([cebu, otherId].sort());
    expect(await ids({ hasInsurance: true })).toEqual([insured, otherId].sort());
    expect(await ids({ city: 'cebu', hasInsurance: true })).toEqual([otherId]);
    expect(await ids({ city: '%' })).toEqual([]);
    expect(await ids({}, 2)).toHaveLength(2);
  });
});
