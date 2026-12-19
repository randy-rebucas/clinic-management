import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { appointments, doctors, patients, patientTenants, referrals, specializations, tenants, visits } from '@/lib/db/schema';
import {
  createReferral,
  firstBookingSince,
  getReferralDetail,
  getReferralForLetter,
  getReferralRow,
  listReferrals,
  referralColumns,
  referralFields,
  referralFormDoctors,
  referralInsights,
  referralOwner,
  referralPartyRecords,
  referralRefExists,
  referralSuggestions,
  updateReferral,
} from '@/lib/data/referrals';
import { resetDb } from './db';

const db = () => getDb();
const DAY = 86_400_000;
const NOW = new Date();
const ago = (days: number) => new Date(NOW.getTime() - days * DAY - 60_000);

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], firstName = 'Ana', lastName = 'Reyes') {
  const id = newId();
  await db().insert(patients).values({ id, firstName, lastName, patientCode: `P-${id.slice(-5)}`, phone: '09171234567', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female' });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function doctor(tenantId: string, lastName: string, extra: Partial<typeof doctors.$inferInsert> = {}) {
  const id = newId();
  await db().insert(doctors).values({ id, tenantId, firstName: 'Jo', lastName, email: `${id}@x.dev`, status: 'active', ...extra });
  return id;
}

async function referral(tenantId: string, patientId: string, v: Partial<typeof referrals.$inferInsert>) {
  const id = newId();
  await db().insert(referrals).values({ id, tenantId, patientId, type: 'external', reason: 'Check-up', referralCode: `REF-${id.slice(-6)}`, ...v });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('referrals', () => {
  it('creates with the next code, seeded from the highest code on file', async () => {
    const t = await tenant('alpha');
    const p = await patient([t]);
    await referral(t, p, { referralCode: 'REF-000041' });
    const r = await createReferral(t, p, { type: 'external', reason: 'Eye check', urgency: 'urgent', receivingClinic: 'St. Luke', referringContact: { name: 'Nurse Joy' }, medications: ['Paracetamol'] });
    expect(r).toMatchObject({ referralCode: 'REF-000042', status: 'pending', receivingClinic: 'St. Luke', referringContactName: 'Nurse Joy', medications: ['Paracetamol'] });
    expect((await createReferral(t, p, { type: 'external', reason: 'x', urgency: 'routine' })).referralCode).toBe('REF-000043');
    expect(referralFields(r)).toMatchObject({ _id: r.id, patient: p, referringContact: { name: 'Nurse Joy' }, urgency: 'urgent' });
    expect(referralFields(r)).not.toHaveProperty('feedback');
    expect(await referralOwner(r.id)).toEqual({ tenantId: t, patientId: p });
  });

  it('updates only while the status is unchanged; unset clears', async () => {
    const t = await tenant('alpha');
    const p = await patient([t]);
    const id = await referral(t, p, { receivingClinic: 'Old', referringContactName: 'X', followUpRequired: true, followUpDate: NOW });
    const cols = referralColumns({ receivingClinic: 'New', status: 'accepted', acceptedDate: NOW }, ['referringContact', 'followUpDate']);
    expect(await updateReferral(t, id, 'accepted', cols)).toBeNull();
    const row = await updateReferral(t, id, 'pending', cols);
    expect(row).toMatchObject({ receivingClinic: 'New', status: 'accepted', referringContactName: null, followUpDate: null });
    expect(await updateReferral(t, id, 'pending', cols)).toBeNull();
  });

  it('lists with filters, search and the clinic’s parties only', async () => {
    const t = await tenant('alpha');
    const other = await tenant('beta');
    const [spec] = await db().insert(specializations).values({ id: newId(), name: 'Cardiology' }).returning();
    const dr = await doctor(t, 'Santos', { specializationId: spec.id, title: 'Dra.' });
    const outsider = await doctor(other, 'Lim');
    const p = await patient([t], 'Maria', 'Dela Cruz');
    const stranger = await patient([other], 'Zed', 'Ko');
    const v = newId();
    await db().insert(visits).values({ id: v, tenantId: t, patientId: p, providerId: null, date: ago(5), visitCode: 'V-1' });

    const internal = await referral(t, p, { type: 'doctor_to_doctor', receivingDoctorId: dr, referringDoctorId: outsider, status: 'pending', urgency: 'stat', referredDate: ago(1), visitId: v });
    const out = await referral(t, p, { receivingClinic: 'Heart Center', status: 'accepted', referredDate: ago(4), specialty: 'Cardio' });
    const inn = await referral(t, p, { referringClinic: 'Barangay HC', status: 'pending', referredDate: ago(20) });
    const fromPatient = await referral(t, p, { type: 'patient_to_patient', referringPatientId: stranger, status: 'completed', referredDate: ago(30) });
    await referral(other, stranger, { receivingClinic: 'Heart Center' });
    const juan = await patient([t], 'Juan', 'Luna');
    const juans = await referral(t, juan, { receivingClinic: 'Eye Clinic', status: 'cancelled', referredDate: ago(40) });

    const ids = async (f: Parameters<typeof listReferrals>[1]) => (await listReferrals(t, f, { offset: 0, limit: 50, list: true })).rows.map((r) => r._id);
    expect(await ids({})).toEqual([internal, out, inn, fromPatient, juans]);
    expect(await ids({ direction: 'out' })).toEqual([out, juans]);
    expect(await ids({ direction: 'in' })).toEqual([inn]);
    expect(await ids({ direction: 'internal' })).toEqual([internal]);
    expect(await ids({ status: 'open' })).toEqual([internal, out, inn]);
    expect(await ids({ urgency: 'high' })).toEqual([internal]);
    expect(await ids({ waiting: '0-2' })).toEqual([internal]);
    expect(await ids({ waiting: '15+' })).toEqual([inn]);
    expect(await ids({ to: `d:${dr}` })).toEqual([internal]);
    expect(await ids({ to: 'c:heart center' })).toEqual([out]);
    expect(await ids({ toMe: dr })).toEqual([internal]);
    expect(await ids({ mine: dr })).toEqual([internal]);
    expect(await ids({ search: 'barangay' })).toEqual([inn]);
    expect(await ids({ search: 'maria dela' })).toEqual([internal, out, inn, fromPatient]);
    expect(await ids({ search: 'luna' })).toEqual([juans]);
    expect(await ids({ search: 'santos' })).toEqual([internal]);
    expect(await ids({ search: 'zed' })).toEqual([]); // not a patient of this clinic
    expect(await ids({ patient: 'nope' })).toEqual([]);

    const page = await listReferrals(t, {}, { offset: 1, limit: 2, list: true, withTotal: true });
    expect(page.total).toBe(5);
    expect(page.rows.map((r) => r._id)).toEqual([out, inn]);

    const [first] = (await listReferrals(t, { direction: 'internal' }, { offset: 0, limit: 5, list: true })).rows;
    expect(first.receivingDoctor).toEqual({ _id: dr, firstName: 'Jo', lastName: 'Santos', title: 'Dra.', specializationId: { _id: spec.id, name: 'Cardiology' } });
    expect(first.referringDoctor).toBeNull(); // another clinic's doctor
    expect(first).not.toHaveProperty('visit');
    expect(first.patient).toEqual({ _id: p, firstName: 'Maria', lastName: 'Dela Cruz', patientCode: expect.any(String) });

    const [full] = (await listReferrals(t, { direction: 'internal' }, { offset: 0, limit: 5, list: false })).rows;
    expect(full.visit).toMatchObject({ _id: v, visitCode: 'V-1' });
    const [pr] = (await listReferrals(t, { direction: 'patient' }, { offset: 0, limit: 5, list: true })).rows;
    expect(pr.referringPatient).toBeNull();
  });

  it('detail, letter, booking and party lookups', async () => {
    const t = await tenant('alpha');
    const dr = await doctor(t, 'Santos', { licenseNumber: 'L-1', ptrNumber: 'PTR-9' });
    const p = await patient([t]);
    const id = await referral(t, p, { type: 'doctor_to_doctor', referringDoctorId: dr, receivingDoctorId: dr, referredDate: ago(3) });
    const detail = await getReferralDetail(t, id);
    expect(detail?.patient).toMatchObject({ _id: p, phone: '09171234567' });
    expect(detail?.patient).not.toHaveProperty('allergies');
    const letter = await getReferralForLetter(t, id);
    expect(letter?.referringDoctor).toMatchObject({ licenseNumber: 'L-1', ptrNumber: 'PTR-9' });
    expect(letter?.patient).toHaveProperty('sex', 'female');
    expect(await getReferralRow(t, 'bad')).toBeNull();
    expect(await getReferralDetail(await tenant('beta'), id)).toBeNull();

    const mk = (daysAgo: number, status: 'scheduled' | 'cancelled', code: string) =>
      db().insert(appointments).values({ id: newId(), tenantId: t, patientId: p, doctorId: dr, appointmentDate: ago(daysAgo), appointmentTime: '09:00', status, appointmentCode: code });
    await mk(5, 'scheduled', 'A-old');
    await mk(2, 'cancelled', 'A-cx');
    await mk(1, 'scheduled', 'A-ok');
    expect((await firstBookingSince(t, p, dr, ago(3)))?.appointmentCode).toBe('A-ok');

    expect(await referralRefExists(t, 'patient', p)).toBe(true);
    expect(await referralRefExists(t, 'receivingDoctor', dr)).toBe(true);
    expect(await referralRefExists(t, 'visit', newId(), p)).toBe(false);
    const parties = await referralPartyRecords(t, { doctors: [dr], patients: [p] });
    expect(parties.doctors.map((d) => d.lastName)).toEqual(['Santos']);
    expect(parties.patients.map((x) => x._id)).toEqual([p]);
  });

  it('form context and insights', async () => {
    const t = await tenant('alpha');
    const [spec] = await db().insert(specializations).values({ id: newId(), name: 'Pediatrics' }).returning();
    const dr = await doctor(t, 'Santos', { specializationId: spec.id });
    await doctor(t, 'Away', { status: 'on-leave' });
    await doctor(t, 'Gone', { status: 'inactive' });
    const p = await patient([t]);
    await referral(t, p, { receivingClinic: ' Heart Center ', specialty: 'Cardio', status: 'pending', urgency: 'urgent', referredDate: ago(1) });
    await referral(t, p, { receivingClinic: 'heart center', specialty: 'cardio', status: 'pending', referredDate: ago(9) });
    await referral(t, p, { referringClinic: 'Barangay HC', status: 'completed', referredDate: ago(2) });
    await referral(t, p, { type: 'doctor_to_doctor', receivingDoctorId: dr, status: 'pending', referredDate: ago(20) });

    expect((await referralFormDoctors(t)).map((d) => [d.lastName, d.specialty])).toEqual([
      ['Away', null],
      ['Santos', 'Pediatrics'],
    ]);
    const s = await referralSuggestions(t);
    expect(s.clinics).toEqual(['Heart Center', 'Barangay HC']);
    expect(s.specialties).toEqual(['Cardio']);

    const x = await referralInsights(t, { me: dr, now: NOW });
    expect(x.status).toEqual({ pending: 3, completed: 1 });
    expect(Object.fromEntries([...x.waiting].map(([k, v]) => [k, v.n]))).toEqual({ '0-2': 1, '8-14': 1, '15+': 1 });
    expect(x.waiting.get('15+')?.oldest).toBe(20);
    expect(x.urgentWaiting).toBe(1);
    expect(x.toMe).toBe(1);
    expect(x.directions).toEqual({ out: 2, in: 1, internal: 1 });
    expect(x.destinations).toEqual([
      { key: 'c:heart center', doctorId: null, doctorName: null, specialty: null, clinic: 'Heart Center', n: 2 },
      { key: `d:${dr}`, doctorId: dr, doctorName: 'Dr. Jo Santos', specialty: 'Pediatrics', clinic: null, n: 1 },
    ]);
    const mine = await referralInsights(t, { mine: dr, me: dr, now: NOW });
    expect(mine.status).toEqual({ pending: 1 });
  });
});
