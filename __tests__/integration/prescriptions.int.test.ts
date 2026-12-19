import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { appointments, doctors, medicines, patients, patientTenants, prescriptions, roles, tenants, users } from '@/lib/db/schema';
import {
  addSentMarkers,
  claimMedicationReminderSlot,
  countPrescribedBy,
  createPrescription,
  currentMedications,
  deletePrescription,
  getPrescription,
  getPrescriptionForSeal,
  listPrescriptions,
  markCopyPrinted,
  medicineUsage,
  nextPrescriptionCode,
  patientPrescriptionCounts,
  patientPrescriptions,
  prescriptionFromVisitOnce,
  prescriptionInsights,
  prescriptionsOfVisit,
  prescriptionsOfVisits,
  recordDispense,
  updatePrescription,
} from '@/lib/data/prescriptions';
import {
  countSeals,
  findReusableSeal,
  getSealBySerial,
  insertSeal,
  nextPrintNumber,
  noteSealVerified,
  revokeSealBySerial,
  revokeSealsSince,
  sealNames,
} from '@/lib/data/document-seals';
import { countVisitsByProviders, createVisit, getVisitForSeal } from '@/lib/data/visits';
import { countDoctorAppointments, createAppointment, nextAppointmentCode } from '@/lib/data/appointments';
import { doctorActivity } from '@/lib/data/doctor-stats';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db()
    .insert(patients)
    .values({ id, firstName: 'Ana', lastName: 'Reyes', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', phone: '09171234567', ...extra });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

const roleOf = new Map<string, string>();
async function login(tenantId: string, name = 'Dr. Jo') {
  let roleId = roleOf.get(tenantId);
  if (!roleId) {
    roleId = newId();
    await db().insert(roles).values({ id: roleId, name: 'doctor', displayName: 'doctor', tenantId });
    roleOf.set(tenantId, roleId);
  }
  const id = newId();
  await db().insert(users).values({ id, name, email: `${id}@x.dev`, password: 'x', tenantId, roleId });
  return id;
}

async function medicine(tenantId: string, name: string) {
  const id = newId();
  await db()
    .insert(medicines)
    .values({ id, tenantId, name, form: 'tablet', strength: '500 mg', unit: 'mg', route: 'oral', category: 'analgesic' });
  return id;
}

const amox = { name: 'Amoxicillin', strength: '500 mg', form: 'capsule', quantity: 21, frequency: 'TID', durationDays: 7 };
const para = { name: 'Paracetamol', strength: '500 mg', quantity: 10, dose: '1 tablet', frequency: 'q6h' };

async function rx(tenantId: string, patientId: string, extra: Partial<Parameters<typeof createPrescription>[1]> = {}) {
  return createPrescription(tenantId, { patientId, medications: [amox], issuedAt: new Date('2030-03-04T01:00:00Z'), ...extra });
}

beforeEach(() => {
  roleOf.clear();
  return resetDb();
});
afterAll(closeDb);

describe('writing prescriptions', () => {
  it('numbers prescriptions per clinic and keeps the medication order', async () => {
    const [a, b] = [await tenant('a'), await tenant('b')];
    const p = await patient([a, b]);
    const first = await createPrescription(a, { patientId: p, medications: [amox, para] });
    const second = await rx(a, p);
    const other = await rx(b, p);
    expect([first.prescriptionCode, second.prescriptionCode, other.prescriptionCode]).toEqual(['RX-000001', 'RX-000002', 'RX-000001']);

    const doc = (await getPrescription(a, first.id.toUpperCase(), {}))!;
    expect(doc._id).toBe(first.id);
    expect(doc.patient).toMatchObject({ _id: p, firstName: 'Ana' });
    expect(doc.medications.map((m) => m.name)).toEqual(['Amoxicillin', 'Paracetamol']);
    expect(doc.pharmacyDispenses).toEqual([]);
    expect(await getPrescription(b, first.id)).toBeNull();
  });

  it('seeds the code counter from codes already written', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    await db().insert(prescriptions).values({ id: newId(), tenantId: t, patientId: p, prescriptionCode: 'RX-000041', issuedAt: new Date() });
    expect(await nextPrescriptionCode(t)).toBe('RX-000042');
  });

  it('keeps only medicine links to this clinic’s medicines', async () => {
    const [a, b] = [await tenant('a'), await tenant('b')];
    const p = await patient([a]);
    const mine = await medicine(a, 'Amoxicillin');
    const theirs = await medicine(b, 'Paracetamol');
    const row = await createPrescription(a, { patientId: p, medications: [{ ...amox, medicineId: mine }, { ...para, medicineId: theirs }, { name: 'Loose', medicineId: newId() }] });
    const doc = (await getPrescription(a, row.id))!;
    expect(doc.medications.map((m) => m.medicineId ?? null)).toEqual([mine, null, null]);
  });

  it('replaces the medications on update only when given', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const row = await rx(t, p);
    await updatePrescription(t, row.id, { notes: 'Take with food' });
    expect((await getPrescription(t, row.id))!.medications.map((m) => m.name)).toEqual(['Amoxicillin']);
    await updatePrescription(t, row.id, { medications: [para] });
    const doc = (await getPrescription(t, row.id))!;
    expect(doc.medications.map((m) => m.name)).toEqual(['Paracetamol']);
    expect(doc.notes).toBe('Take with food');
    expect(await updatePrescription(await tenant('b'), row.id, { notes: 'x' })).toBeNull();
  });

  it('deletes only this clinic’s prescription', async () => {
    const [a, b] = [await tenant('a'), await tenant('b')];
    const p = await patient([a]);
    const row = await rx(a, p);
    expect(await deletePrescription(b, row.id)).toBe('missing');
    expect(await deletePrescription(a, row.id)).toBe('deleted');
    expect(await deletePrescription(a, row.id)).toBe('missing');
  });
});

describe('listing', () => {
  it('filters by waiting status, medicine and search', async () => {
    const t = await tenant('a');
    const ana = await patient([t]);
    const ben = await patient([t], { firstName: 'Ben', lastName: 'Cruz', patientCode: 'P-777' });
    const a = await rx(t, ana);
    const b = await createPrescription(t, { patientId: ben, medications: [para], status: 'dispensed' });

    const ids = async (q: Parameters<typeof listPrescriptions>[1]) => (await listPrescriptions(t, q, { limit: 10 })).rows.map((r) => r._id);
    expect(await ids({ status: 'waiting' })).toEqual([a.id]);
    expect(await ids({ medication: 'paracetamol' })).toEqual([b.id]);
    expect(await ids({ search: 'amoxi' })).toEqual([a.id]);
    expect(await ids({ search: 'ben cruz' })).toEqual([b.id]);
    expect(await ids({ search: 'P-777' })).toEqual([b.id]);
    expect(await ids({ search: a.prescriptionCode! })).toEqual([a.id]);
    expect((await listPrescriptions(t, {}, { limit: 1, offset: 0 })).total).toBe(2);
  });

  it('reads a patient’s prescriptions, counts and current medicines', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const old = await rx(t, p, { issuedAt: new Date('2030-01-01T00:00:00Z') });
    const recent = await createPrescription(t, { patientId: p, medications: [para], issuedAt: new Date('2030-02-01T00:00:00Z'), status: 'completed' });
    expect((await patientPrescriptions(t, p)).map((r) => r._id)).toEqual([recent.id, old.id]);
    expect((await patientPrescriptions(t, p, { oldestFirst: true })).map((r) => r._id)).toEqual([old.id, recent.id]);
    expect((await patientPrescriptions(t, p, { statuses: ['completed'] })).map((r) => r._id)).toEqual([recent.id]);
    expect(await patientPrescriptionCounts(t, p)).toEqual({ total: 2, waiting: 1 });
    expect((await currentMedications(t, p)).map((m) => m.name)).toEqual(['Amoxicillin']);
  });

  it('finds the prescriptions of visits', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const v = await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-03-01T01:00:00Z' });
    const linked = await rx(t, p, { visitId: v.id });
    const listed = await rx(t, p, { status: 'cancelled' });
    expect((await prescriptionsOfVisit(t, v.id)).map((r) => r._id)).toEqual([linked.id]);
    expect((await prescriptionsOfVisit(t, v.id, { alsoIds: [listed.id] })).map((r) => r._id).sort()).toEqual([linked.id, listed.id].sort());
    expect((await prescriptionsOfVisit(t, v.id, { alsoIds: [listed.id], statuses: ['active'] })).map((r) => r._id)).toEqual([linked.id]);
    expect((await prescriptionsOfVisits(t, [v.id], ['active'])).map((r) => r.visit)).toEqual([v.id]);
  });
});

describe('dispensing and tracking', () => {
  it('records a dispense only at the position the caller read', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const row = await rx(t, p);
    const dispense = { dispensedBy: 'Front desk', quantityDispensed: 10, items: [{ medicationIndex: 0, quantity: 10 }] };

    expect(await recordDispense(t, row.id, 1, dispense, 'partially-dispensed')).toBeNull();
    expect((await recordDispense(t, row.id, 0, dispense, 'partially-dispensed'))?.status).toBe('partially-dispensed');
    // A second caller that read no dispenses loses.
    expect(await recordDispense(t, row.id, 0, dispense, 'dispensed')).toBeNull();
    expect((await recordDispense(t, row.id, 1, { ...dispense, quantityDispensed: 11 }, 'dispensed'))?.status).toBe('dispensed');
    // Fully dispensed: closed to more.
    expect(await recordDispense(t, row.id, 2, dispense, 'dispensed')).toBeNull();

    const doc = (await getPrescription(t, row.id))!;
    expect(doc.pharmacyDispenses.map((d) => d.quantityDispensed)).toEqual([10, 11]);
  });

  it('serializes racing dispenses at one position', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const row = await rx(t, p);
    const dispense = { dispensedBy: 'x', quantityDispensed: 1, items: [{ medicationIndex: 0, quantity: 1 }] };
    const results = await Promise.all([0, 1, 2, 3].map(() => recordDispense(t, row.id, 0, dispense, 'partially-dispensed')));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('notes printed copies without dropping earlier fields', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const row = await rx(t, p);
    await markCopyPrinted(t, row.id, 'patient', u);
    await markCopyPrinted(t, row.id, 'clinic', u);
    const [{ copies }] = await db().select({ copies: prescriptions.copies }).from(prescriptions).where(eq(prescriptions.id, row.id));
    expect(copies?.patientCopy).toMatchObject({ printedBy: u, digitalCopySent: false });
    expect(copies?.clinicCopy).toMatchObject({ archivedBy: u, location: 'Digital Archive' });
  });

  it('keeps sent markers a sorted set and claims a reminder slot once', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const row = await rx(t, p);
    await addSentMarkers(t, row.id, 'expiryWarningsSent', [7, 3]);
    await addSentMarkers(t, row.id, 'expiryWarningsSent', [3, 1]);
    const [r] = await db().select().from(prescriptions).where(eq(prescriptions.id, row.id));
    expect(r.expiryWarningsSent).toEqual([1, 3, 7]);

    expect(await claimMedicationReminderSlot(t, row.id, '2030-03-04 08')).toBe(true);
    expect(await claimMedicationReminderSlot(t, row.id, '2030-03-04 08')).toBe(false);
    expect(await claimMedicationReminderSlot(t, row.id, '2030-03-04 14')).toBe(true);
  });

  it('makes one prescription from a visit saved twice at once', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const v = await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-03-01T01:00:00Z' });
    const make = () => ({ patientId: p, visitId: v.id, medications: [amox] });
    const results = await Promise.all([0, 1, 2].map(() => prescriptionFromVisitOnce(t, v.id, make)));
    expect(results.filter((r) => r?.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r!.doc._id)).size).toBe(1);
    expect(await prescriptionFromVisitOnce(t, newId(), null)).toBeNull();
  });
});

describe('reports', () => {
  it('summarizes status, days and top medicines', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    await rx(t, p, { prescribedById: u, issuedAt: new Date('2030-03-04T01:00:00Z') });
    await createPrescription(t, { patientId: p, prescribedById: u, medications: [amox, para], issuedAt: new Date('2030-03-04T20:00:00Z') });
    await rx(t, p, { status: 'cancelled', issuedAt: new Date('2030-03-04T01:00:00Z') });

    const out = await prescriptionInsights(t, { from30: new Date('2030-02-01'), from90: new Date('2030-01-01'), tz: 'Asia/Manila' });
    expect(out.status).toEqual({ active: 2, cancelled: 1 });
    // 20:00Z is the next day in Manila.
    expect(Object.fromEntries(out.perDay)).toEqual({ '2030-03-04': 1, '2030-03-05': 1 });
    expect(out.medicines).toEqual([
      { name: 'Amoxicillin', count: 2 },
      { name: 'Paracetamol', count: 1 },
    ]);
    expect((await prescriptionInsights(t, { prescribedById: newId(), from30: new Date('2030-02-01'), from90: new Date('2030-01-01'), tz: 'UTC' })).status).toEqual({});
  });

  it('counts medicine usage, linked and by name', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const m = await medicine(t, 'Amoxicillin');
    await createPrescription(t, { patientId: p, medications: [{ ...amox, medicineId: m }, para], issuedAt: new Date('2030-03-01') });
    await createPrescription(t, { patientId: p, medications: [{ ...para, name: ' paracetamol ' }], issuedAt: new Date('2030-03-02') });
    const usage = await medicineUsage(t, new Date('2030-01-01'));
    expect(usage.linked).toEqual([{ medicineId: m, lines: 1, last: new Date('2030-03-01') }]);
    expect(usage.named).toMatchObject([{ key: 'paracetamol', name: 'Paracetamol', lines: 2, dose: '1 tablet' }]);
    expect(usage).toMatchObject({ lines: 3, prescriptions: 2 });
  });

  it('counts a doctor’s records for delete checks and stats', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const doctorId = newId();
    await db().insert(doctors).values({ id: doctorId, tenantId: t, firstName: 'Jo', lastName: 'Cruz', email: `${doctorId}@x.dev` });
    await createAppointment(t, { patientId: p, doctorId, appointmentDate: new Date('2030-03-04T01:00:00Z'), appointmentTime: '09:00', appointmentCode: await nextAppointmentCode(t) });
    await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-03-04T01:00:00Z' });
    await rx(t, p, { prescribedById: u });

    expect(await countDoctorAppointments(t, doctorId)).toBe(1);
    expect(await countVisitsByProviders(t, [u])).toBe(1);
    expect(await countPrescribedBy(t, [u])).toBe(1);
    expect(await countDoctorAppointments(await tenant('b'), doctorId)).toBe(0);

    const activity = await doctorActivity(t, [doctorId], [u], { start: new Date('2030-03-01'), end: new Date('2030-03-31') });
    expect(activity.appointments).toEqual([{ owner: doctorId, status: 'scheduled', count: 1 }]);
    expect(activity.visits).toHaveLength(1);
    expect(activity.prescriptions).toEqual([{ owner: u, status: 'active', count: 1 }]);
    expect((await doctorActivity(t, [doctorId], [u], { start: new Date('2031-01-01') })).appointments).toEqual([]);
    expect(await db().select().from(appointments)).toHaveLength(1);
  });
});

describe('document seals', () => {
  const seal = (tenantId: string | null, documentId: string, extra: Record<string, unknown> = {}) => ({
    tenantId,
    serial: newId().slice(-16).toUpperCase(), // the counter end: ids made in one second share their start
    documentType: 'prescription' as const,
    documentId,
    copyType: 'original' as const,
    printNumber: 1,
    contentHash: 'h1',
    signature: 's',
    issuedAt: new Date(),
    ...extra,
  });

  it('stores, reuses, numbers, verifies and revokes seals', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t, 'Nurse Mia');
    const row = await rx(t, p);

    expect(await nextPrintNumber(t, 'prescription', row.id)).toBe(1);
    const first = seal(t, row.id.toUpperCase());
    expect(await insertSeal(first)).toBe(true);
    expect(await insertSeal({ ...first })).toBe(false);
    expect(await countSeals(t, 'prescription', row.id)).toBe(1);
    expect(await nextPrintNumber(t, 'prescription', row.id)).toBe(2);

    const reusable = await findReusableSeal({ tenantId: t, documentType: 'prescription', documentId: row.id, copyType: 'original', contentHash: 'h1' });
    expect(reusable?.serial).toBe(first.serial);
    expect(await findReusableSeal({ tenantId: t, documentType: 'prescription', documentId: row.id, copyType: 'original', contentHash: 'h2' })).toBeNull();

    const stored = (await getSealBySerial(first.serial))!;
    await noteSealVerified(stored.id);
    expect((await getSealBySerial(first.serial))!.verificationCount).toBe(1);

    expect(await revokeSealBySerial(first.serial, await tenant('b'), { reason: 'x' })).toBe(false);
    expect(await revokeSealBySerial(first.serial, t, { userId: u, reason: 'Wrong dose' })).toBe(true);
    expect((await getSealBySerial(first.serial))!.revokedReason).toBe('Wrong dose');
    expect(await findReusableSeal({ tenantId: t, documentType: 'prescription', documentId: row.id, copyType: 'original', contentHash: 'h1' })).toBeNull();

    const names = await sealNames([p], [u]);
    expect(names.patients.get(p)).toMatchObject({ firstName: 'Ana', lastName: 'Reyes' });
    expect(names.users.get(u)).toMatchObject({ name: 'Nurse Mia' });
  });

  it('revokes the patient copies issued since a date', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const v = await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-03-01T01:00:00Z' });
    const since = new Date('2030-03-02T00:00:00Z');
    const kinds = { documentType: 'medical_certificate' as const };
    const before = seal(t, v.id, { ...kinds, copyType: 'patient', issuedAt: new Date('2030-03-01T00:00:00Z') });
    const after = seal(t, v.id, { ...kinds, copyType: 'patient', issuedAt: new Date('2030-03-03T00:00:00Z') });
    const original = seal(t, v.id, { ...kinds, copyType: 'original', issuedAt: new Date('2030-03-03T00:00:00Z') });
    for (const s of [before, after, original]) await insertSeal(s);

    expect(await revokeSealsSince({ tenantId: t, documentType: 'medical_certificate', documentId: v.id, copyType: 'patient', since }, { userId: u, reason: 'Withdrawn' })).toBe(1);
    expect((await getSealBySerial(before.serial))!.revokedAt).toBeNull();
    expect((await getSealBySerial(after.serial))!.revokedAt).not.toBeNull();
    expect((await getSealBySerial(original.serial))!.revokedAt).toBeNull();
  });

  it('loads the sealed documents of a clinic, or with no clinic', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const v = await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-03-01T01:00:00Z' });
    const row = await rx(t, p, { visitId: v.id });
    expect((await getPrescriptionForSeal(t, row.id))).toMatchObject({ _id: row.id, patient: p, visit: v.id });
    expect(await getPrescriptionForSeal(null, row.id)).toBeNull();
    expect(await getPrescriptionForSeal(await tenant('b'), row.id)).toBeNull();
    expect((await getVisitForSeal(t, v.id))).toMatchObject({ _id: v.id, patient: p });
    expect(await getVisitForSeal(null, v.id)).toBeNull();
  });
});
