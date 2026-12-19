import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { patientPreExistingConditions, patients, patientTenants, tenants } from '@/lib/db/schema';
import {
  clinicHasPatientEmail,
  createClinicPatient,
  exportClinicPatients,
} from '@/lib/data/patients';
import {
  apiGetPatient,
  apiListPatients,
  demographicsReport,
  patientInsights,
  possibleDuplicatePatients,
} from '@/lib/data/patient-roster';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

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

beforeEach(resetDb);
afterAll(closeDb);

describe('insights and demographics', () => {
  it('count only this clinic, by month, age window, sex and tag', async () => {
    const t = await tenant('ins');
    const other = await tenant('other');
    await seedPatient([t], { tags: ['vip', 'diabetic'], createdAt: new Date('2026-11-10T20:00:00Z') });
    // 16:30 UTC on Nov 30 is Dec 1 in Manila.
    await seedPatient([t], { tags: ['vip', 'vip'], sex: 'male', active: false, createdAt: new Date('2026-11-30T16:30:00Z') });
    await seedPatient([other, t], { dateOfBirth: new Date('2015-01-01T00:00:00Z'), createdAt: new Date('2025-06-01T00:00:00Z') });
    await seedPatient([other], { tags: ['vip'] });

    const boundaries = [new Date('1800-01-01'), new Date('2000-01-01'), new Date('2100-01-01')];
    const raw = await patientInsights(t, { tz: 'Asia/Manila', firstMonth: new Date('2026-01-01T00:00:00Z'), ageBoundaries: boundaries });

    expect(raw.total).toBe(3);
    expect(raw.active).toBe(2);
    expect(Object.fromEntries(raw.months.map((m) => [m.key, m.n]))).toEqual({ '2026-11': 1, '2026-12': 1 });
    expect(raw.ageWindows).toEqual([2, 1]);
    expect(Object.fromEntries(raw.sex.map((s) => [s.sex, s.n]))).toEqual({ female: 2, male: 1 });
    // A tag repeated on one record counts twice, as $unwind did.
    expect(raw.tags).toEqual([
      { tag: 'vip', n: 3 },
      { tag: 'diabetic', n: 1 },
    ]);
  });

  it('demographics: on file, discounts (senior by flag or age), cities and days in range', async () => {
    const t = await tenant('demo');
    const a = await seedPatient([t], {
      allergies: [{ substance: 'penicillin', reaction: 'rash', severity: 'mild' }],
      identifiersPhilHealth: '12-3456',
      addressCity: ' Quezon City ',
      dateOfBirth: new Date('1950-01-01T00:00:00Z'),
      createdAt: new Date('2026-12-02T03:00:00Z'),
    });
    await db().insert(patientPreExistingConditions).values({ id: newId(), patientId: a, position: 0, condition: 'asthma' });
    await seedPatient([t], {
      allergies: [],
      identifiersPhilHealth: '',
      addressCity: 'Quezon City',
      discountEligibility: { senior: { eligible: true }, pwd: { eligible: true }, membership: { eligible: false } },
      createdAt: new Date('2026-12-05T03:00:00Z'),
    });
    await seedPatient([t], { addressCity: '', createdAt: new Date('2026-10-01T00:00:00Z') });

    const r = await demographicsReport(t, {
      tz: 'Asia/Manila',
      start: new Date('2026-11-30T16:00:00Z'),
      end: new Date('2026-12-31T15:59:59Z'),
      ageBoundaries: [new Date('1800-01-01'), new Date('2100-01-01')],
      seniorBornBy: new Date('1966-12-10T23:59:59Z'),
    });
    expect(r).toMatchObject({ total: 3, withConditions: 1, withAllergies: 1, withPhilHealth: 1, senior: 2, pwd: 1, member: 0 });
    expect(r.ageWindows).toEqual([3]);
    expect(r.cities).toEqual([{ city: 'Quezon City', n: 2 }]);
    expect(Object.fromEntries(r.days.map((d) => [d.key, d.n]))).toEqual({ '2026-12-02': 1, '2026-12-05': 1 });
  });
});

describe('possible duplicates', () => {
  it('match name, last name + birth day, or phone digits; this clinic only; exclude', async () => {
    const t = await tenant('dup');
    const other = await tenant('dup2');
    const byName = await seedPatient([t], { firstName: 'JUAN', lastName: 'dela cruz', phone: '0999 000 0000' });
    const byBirth = await seedPatient([t], { firstName: 'Pedro', lastName: 'Dela Cruz', dateOfBirth: new Date('1985-02-03T10:00:00Z'), phone: '1' });
    const byPhone = await seedPatient([t], { firstName: 'X', lastName: 'Y', phone: '+63 917-555-1234' });
    await seedPatient([other], { firstName: 'Juan', lastName: 'Dela Cruz', phone: '09175551234' });

    const rows = await possibleDuplicatePatients(t, {
      firstName: 'Juan',
      lastName: 'Dela Cruz',
      dayStart: new Date('1985-02-03T00:00:00Z'),
      phoneDigits: '9175551234',
    });
    expect(rows.map((r) => r._id).sort()).toEqual([byName, byBirth, byPhone].sort());

    const excluded = await possibleDuplicatePatients(t, { firstName: 'Juan', lastName: 'Dela Cruz', excludeId: byName.toUpperCase() });
    expect(excluded).toEqual([]);
  });
});

describe('export and self-registration helpers', () => {
  it('export returns only this clinic\'s records, with conditions, in id order', async () => {
    const t = await tenant('exp');
    const other = await tenant('exp2');
    const mine = await seedPatient([t], { addressCity: 'Makati' });
    await db().insert(patientPreExistingConditions).values({ id: newId(), patientId: mine, position: 0, condition: 'asthma' });
    const theirs = await seedPatient([other]);

    const docs = await exportClinicPatients(t, [mine.toUpperCase(), theirs, 'nope']);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ _id: mine, address: { city: 'Makati' }, preExistingConditions: [{ condition: 'asthma' }] });
    expect(docs[0]).not.toHaveProperty('password');
  });

  it('email check is per clinic; a self-registered record is marked', async () => {
    const t = await tenant('pub');
    const other = await tenant('pub2');
    await seedPatient([other], { email: 'ana@example.com' });
    expect(await clinicHasPatientEmail(t, 'ana@example.com')).toBe(false);

    const p = await createClinicPatient(
      t,
      { firstName: 'Ana', lastName: 'Reyes', dateOfBirth: '1990-05-01', sex: 'female', phone: '0917', email: 'ana@example.com' },
      { selfRegistered: true }
    );
    expect(p).toMatchObject({ selfRegistered: true, active: true, tenantIds: [t] });
    expect(await clinicHasPatientEmail(t, 'ana@example.com')).toBe(true);
  });
});

describe('public API reads', () => {
  it('pages newest id first with a cursor, searches, filters by update time; get by id', async () => {
    const t = await tenant('api');
    const other = await tenant('api2');
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await seedPatient([t], { firstName: `P${i}`, addressCity: 'Pasig', patientCode: `CLINIC-90${i}` }));
    const foreign = await seedPatient([other]);
    const sorted = [...ids].sort().reverse();

    const first = await apiListPatients(t, { take: 2 });
    expect(first.map((p) => p._id)).toEqual(sorted.slice(0, 2));
    const next = await apiListPatients(t, { before: first[1]._id, take: 2 });
    expect(next.map((p) => p._id)).toEqual(sorted.slice(2));

    const found = await apiListPatients(t, { search: 'clinic-901', take: 10 });
    expect(found.map((p) => p._id)).toEqual([ids[1]]);

    await db().update(patients).set({ updatedAt: new Date('2020-01-01T00:00:00Z') }).where(sql`${patients.id} <> ${ids[0]}`);
    const recent = await apiListPatients(t, { updatedSince: new Date('2025-01-01T00:00:00Z'), take: 10 });
    expect(recent.map((p) => p._id)).toEqual([ids[0]]);

    const one = await apiGetPatient(t, ids[0].toUpperCase());
    expect(one).toMatchObject({ _id: ids[0], firstName: 'P0', address: { city: 'Pasig' }, active: true });
    expect(one).not.toHaveProperty('email');
    expect(await apiGetPatient(t, foreign)).toBeNull();
  });
});
