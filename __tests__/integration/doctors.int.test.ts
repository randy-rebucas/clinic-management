import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('@/lib/email', () => ({
  isEmailConfigured: () => false,
  sendEmail: vi.fn(),
  generateSetPasswordEmail: vi.fn(() => ({ subject: '', html: '', text: '' })),
}));

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { pgError } from '@/lib/db/errors';
import { admins, doctors, roles, specializations, tenants, users } from '@/lib/db/schema';
import {
  addDoctorNote,
  countActiveDoctors,
  createDoctor,
  deleteDoctor,
  doctorLogins,
  findDoctorLogin,
  getDoctor,
  getDoctorSignature,
  getSignerByUser,
  getSignerDoctor,
  listDoctors,
  listDoctorSummaries,
  myDoctorProfileId,
  removeDoctorNote,
  setDoctorPerformanceMetrics,
  setDoctorSignature,
  updateDoctor,
} from '@/lib/data/doctors';
import {
  createSpecialization,
  findSpecializationByNameCI,
  listActiveSpecializations,
  resolveSpecialization,
  specializationNames,
} from '@/lib/data/specializations';
import { getAccountWithRole, hasActiveAdminProfile } from '@/lib/data/admins';
import { createStandardRole } from '@/lib/standard-roles';
import { dbErrorResponse } from '@/app/api/doctors/_lib/doctor-input';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain, displayName: `${subdomain} clinic` });
  return id;
}

async function specialty(name: string, extra: Partial<typeof specializations.$inferInsert> = {}) {
  const id = newId();
  await db().insert(specializations).values({ id, name, category: 'Specialty', ...extra });
  return id;
}

const doctor = (email: string, specializationId: string, extra: Record<string, unknown> = {}) => ({
  firstName: 'Ana',
  lastName: 'Reyes',
  email,
  phone: '09170000000',
  licenseNumber: `LIC-${email}`,
  specializationId,
  ...extra,
});

beforeEach(resetDb);
afterAll(closeDb);

describe('specialties', () => {
  it('lists active ones by name, filtered by category and search (wildcards literal)', async () => {
    await specialty('Pediatrics');
    await specialty('Cardiology');
    await specialty('100%_Off', { category: 'Other' });
    await specialty('Retired', { active: false });
    expect((await listActiveSpecializations()).map((s) => s.name)).toEqual(['100%_Off', 'Cardiology', 'Pediatrics']);
    expect((await listActiveSpecializations({ category: 'Other' })).map((s) => s.name)).toEqual(['100%_Off']);
    expect((await listActiveSpecializations({ search: 'DIA' })).map((s) => s.name)).toEqual(['Pediatrics']);
    expect((await listActiveSpecializations({ search: '%' })).map((s) => s.name)).toEqual(['100%_Off']);
    expect((await findSpecializationByNameCI('pediatrics'))?.name).toBe('Pediatrics');
    expect(await findSpecializationByNameCI('pedia%')).toBeNull();
  });

  it('resolves a name, follows names that are ids, never stores an id as a name, creates new ones', async () => {
    // Pediatrics ← "PEDS" ← "LINK": the chain an older form left behind.
    const peds = await specialty('Pediatrics');
    const link = await specialty(peds);
    const top = await specialty(link);
    expect(await resolveSpecialization({ specialization: 'Pediatrics' })).toEqual({ specializationId: peds });
    expect(await resolveSpecialization({ specialization: link })).toEqual({ specializationId: peds });
    expect(await resolveSpecialization({ specialization: top.toUpperCase() })).toEqual({ specializationId: peds });
    expect(await resolveSpecialization({ specialization: newId() })).toEqual({ error: 'Choose the specialty from the list, or type its name' });
    expect(await resolveSpecialization({ specialization: '  ' })).toEqual({ error: 'Specialization is required' });

    const made = await resolveSpecialization({ specialization: 'Sports Medicine' });
    const again = await resolveSpecialization({ specialization: 'Sports Medicine' });
    expect(made).toEqual(again);
    const [row] = await db().select().from(specializations).where(eq(specializations.name, 'Sports Medicine'));
    expect(row).toMatchObject({ active: true, category: 'Specialty' });
    expect(await resolveSpecialization({ specializationId: peds, specialization: 'ignored' })).toEqual({ specializationId: peds });

    expect(await specializationNames([peds, 'nope', null])).toEqual(new Map([[peds, 'Pediatrics']]));
    const created = await createSpecialization({ name: 'Dermatology' });
    expect(created).toMatchObject({ name: 'Dermatology', active: true });
  });
});

describe('adding doctors', () => {
  it('creates the profile and an invited account with the doctor role, in the API shape', async () => {
    const t = await tenant('add');
    const spec = await specialty('Cardiology');
    const { doctor: d, account, created } = await createDoctor(t, doctor(' Ana@X.dev ', spec, { schedule: [{ dayOfWeek: 1, startTime: '09:00', endTime: '17:00', isAvailable: true }] }));
    expect(created).toBe(true);
    expect(d).toMatchObject({
      _id: expect.any(String),
      tenantId: t,
      email: 'ana@x.dev',
      status: 'active',
      specializationId: { _id: spec, name: 'Cardiology', description: null, category: 'Specialty' },
      schedule: [{ dayOfWeek: 1, startTime: '09:00', endTime: '17:00', isAvailable: true }],
    });
    expect(d).not.toHaveProperty('id');
    expect(d).not.toHaveProperty('signatureImage');
    expect(d).not.toHaveProperty('performanceMetrics');
    expect(account).toMatchObject({ email: 'ana@x.dev', name: 'Ana Reyes', mustSetPassword: true, doctorProfile: d._id });
    const [role] = await db().select().from(roles).where(eq(roles.id, account!.roleId));
    expect(role).toMatchObject({ name: 'doctor', tenantId: t });
  });

  it("links an existing profile-less account of the clinic (an admin adding themselves)", async () => {
    const t = await tenant('link');
    const spec = await specialty('Cardiology');
    const { role: adminRole } = await createStandardRole(t, 'admin');
    const me = newId();
    await db().insert(users).values({ id: me, tenantId: t, name: 'Owner', email: 'owner@x.dev', password: 'x', roleId: adminRole.id });
    const { doctor: d, account, created } = await createDoctor(t, doctor('owner@x.dev', spec));
    expect(created).toBe(false);
    expect(account).toMatchObject({ id: me, doctorProfile: d._id });
    expect(await myDoctorProfileId(t, me)).toBe(d._id);
    expect(await findDoctorLogin(t, d._id)).toEqual({ id: me, roleName: 'admin' });
  });

  it('refuses a duplicate email or licence number, naming the field', async () => {
    const t = await tenant('dup');
    const spec = await specialty('Cardiology');
    await createDoctor(t, doctor('ana@x.dev', spec, { licenseNumber: 'L1' }));
    const byEmail = await createDoctor(t, doctor('ana@x.dev', spec, { licenseNumber: 'L2' })).catch((e) => e);
    const byLicence = await createDoctor(t, doctor('bea@x.dev', spec, { licenseNumber: 'L1' })).catch((e) => e);
    const badSpec = await createDoctor(t, doctor('cy@x.dev', newId())).catch((e) => e);
    expect(pgError(byEmail)?.code).toBe('23505');
    expect(await dbErrorResponse(byEmail)!.json()).toMatchObject({ field: 'email' });
    expect(await dbErrorResponse(byLicence)!.json()).toMatchObject({ field: 'licenseNumber' });
    expect(dbErrorResponse(badSpec)!.status).toBe(400);
    expect(dbErrorResponse(new Error('other'))).toBeNull();
    // Another clinic may reuse both.
    const other = await tenant('other');
    await expect(createDoctor(other, doctor('ana@x.dev', spec, { licenseNumber: 'L1' }))).resolves.toBeTruthy();
  });
});

describe('doctor profiles', () => {
  it('lists newest first, reads, updates, summarises and counts within the clinic', async () => {
    const t = await tenant('rd');
    const other = await tenant('rd2');
    const spec = await specialty('Cardiology');
    const { doctor: a } = await createDoctor(t, doctor('a@x.dev', spec, { lastName: 'Zamora' }));
    const { doctor: b } = await createDoctor(t, doctor('b@x.dev', spec, { lastName: 'Bautista', status: 'on-leave' }));
    await createDoctor(other, doctor('c@x.dev', spec));

    const list = await listDoctors(t);
    expect(list.map((d) => d._id)).toEqual([b._id, a._id]);
    expect(list[0]).not.toHaveProperty('availabilityOverrides');
    expect(await getDoctor(other, a._id)).toBeNull();
    expect(await getDoctor(t, 'nope')).toBeNull();

    const updated = await updateDoctor(t, a._id, { email: 'NEW@x.dev', status: 'inactive', availabilityOverrides: [{ date: '2026-12-25T12:00:00.000Z', isAvailable: false, reason: 'Holiday' }] });
    expect(updated).toMatchObject({ email: 'new@x.dev', status: 'inactive', availabilityOverrides: [{ reason: 'Holiday' }] });
    expect(await updateDoctor(other, a._id, { status: 'active' })).toBeNull();

    expect((await listDoctorSummaries(t)).map((d) => d.lastName)).toEqual(['Bautista', 'Zamora']);
    const roster = await listDoctorSummaries(t, { statuses: ['active', 'on-leave'], withHours: true });
    expect(roster).toEqual([expect.objectContaining({ id: b._id, specialization: 'Cardiology', schedule: [], availabilityOverrides: [] })]);
    expect(await countActiveDoctors(t)).toBe(0);
    await updateDoctor(t, b._id, { status: 'active' });
    expect(await countActiveDoctors(t)).toBe(1);
  });

  it('keeps a stored rating when the appointment counts are refreshed', async () => {
    const t = await tenant('pm');
    const spec = await specialty('Cardiology');
    const { doctor: d } = await createDoctor(t, doctor('a@x.dev', spec));
    await db().update(doctors).set({ performanceMetrics: { totalAppointments: 0, completedAppointments: 0, cancelledAppointments: 0, noShowAppointments: 0, averageRating: 4.5, lastUpdated: '' } }).where(eq(doctors.id, d._id));
    await setDoctorPerformanceMetrics(t, d._id, { totalAppointments: 5, completedAppointments: 3, cancelledAppointments: 1, noShowAppointments: 1 });
    const [row] = await db().select({ m: doctors.performanceMetrics }).from(doctors).where(eq(doctors.id, d._id));
    expect(row.m).toMatchObject({ totalAppointments: 5, averageRating: 4.5 });
  });

  it('deletes the profile with its doctor-only login, or keeps and unlinks an admin login', async () => {
    const t = await tenant('del');
    const spec = await specialty('Cardiology');
    const { doctor: a, account: accA } = await createDoctor(t, doctor('a@x.dev', spec));
    await addDoctorNote(t, a._id, { note: 'own notes go with the profile', createdById: accA!.id, isImportant: false });
    expect(await deleteDoctor(t, a._id, { userId: accA!.id, action: 'remove' })).toBe('removed');
    expect(await getDoctor(t, a._id)).toBeNull();
    expect(await db().select().from(users).where(eq(users.id, accA!.id))).toEqual([]);

    // A login that wrote a note on another doctor can't be deleted: it is closed instead.
    const { doctor: c, account: accC } = await createDoctor(t, doctor('c@x.dev', spec));
    const { doctor: e } = await createDoctor(t, doctor('e@x.dev', spec));
    await addDoctorNote(t, e._id, { note: 'by c', createdById: accC!.id, isImportant: false });
    expect(await deleteDoctor(t, c._id, { userId: accC!.id, action: 'remove' })).toBe('closed');
    const [closed] = await db().select({ status: users.status, doctor: users.doctorProfileId }).from(users).where(eq(users.id, accC!.id));
    expect(closed).toEqual({ status: 'inactive', doctor: null });
    expect(await getDoctor(t, c._id)).toBeNull();

    const { doctor: b, account: accB } = await createDoctor(t, doctor('b@x.dev', spec));
    expect(await deleteDoctor(t, b._id, { userId: accB!.id, action: 'unlink' })).toBe('unlinked');
    const [kept] = await db().select({ doctor: users.doctorProfileId }).from(users).where(eq(users.id, accB!.id));
    expect(kept).toEqual({ doctor: null });
    expect(await doctorLogins(t, [b._id])).toEqual(new Map());
  });
});

describe('internal notes', () => {
  it('adds in order with the author, removes by id or by place, within the clinic', async () => {
    const t = await tenant('notes');
    const other = await tenant('notes2');
    const spec = await specialty('Cardiology');
    const { doctor: d, account } = await createDoctor(t, doctor('a@x.dev', spec));
    await addDoctorNote(t, d._id, { note: 'first', createdById: account!.id, isImportant: true });
    await addDoctorNote(t, d._id, { note: 'second', createdById: 'not-an-id', isImportant: false });
    const third = await addDoctorNote(t, d._id, { note: 'third', createdById: account!.id, isImportant: false });
    expect(third!.notes.map((n) => n.note)).toEqual(['first', 'second', 'third']);
    expect(third!.notes[0]).toMatchObject({ isImportant: true, createdBy: { _id: account!.id, name: 'Ana Reyes' } });
    expect(third!.notes[1].createdBy).toBeNull();
    expect(await addDoctorNote(other, d._id, { note: 'x', createdById: account!.id, isImportant: false })).toBeNull();

    const byIndex = await removeDoctorNote(t, d._id, { index: 1 });
    expect(typeof byIndex !== 'string' && byIndex.notes.map((n) => n.note)).toEqual(['first', 'third']);
    const firstId = typeof byIndex !== 'string' ? byIndex.notes[0]._id : '';
    expect(await removeDoctorNote(other, d._id, { noteId: firstId })).toBe('doctor');
    expect(await removeDoctorNote(t, d._id, { noteId: newId() })).toBe('note');
    expect(await removeDoctorNote(t, d._id, { index: 5 })).toBe('note');
    const byId = await removeDoctorNote(t, d._id, { noteId: firstId });
    expect(typeof byId !== 'string' && byId.notes.map((n) => n.note)).toEqual(['third']);

    const withNotes = await getDoctor(t, d._id, { withNotes: true });
    expect(withNotes!.internalNotes).toHaveLength(1);
    expect(await getDoctor(t, d._id)).not.toHaveProperty('internalNotes');
  });
});

describe('signature and signers', () => {
  it('saves, reads and removes the signature; signers resolve by doctor or login', async () => {
    const t = await tenant('sig');
    const spec = await specialty('Cardiology');
    const { doctor: d, account } = await createDoctor(t, doctor('a@x.dev', spec, { title: 'Dr.', ptr: 'P1', ptrNumber: 'PN1' }));
    expect(await getDoctorSignature(d._id)).toEqual({ image: null, updatedAt: null });
    const at = await setDoctorSignature(d._id, 'data:image/png;base64,AAAA');
    expect(await getDoctorSignature(d._id)).toEqual({ image: 'data:image/png;base64,AAAA', updatedAt: at });
    expect(await getDoctor(t, d._id)).not.toHaveProperty('signatureImage');

    expect(await getSignerDoctor(t, d._id)).toMatchObject({ id: d._id, ptrNumber: 'PN1', signatureImage: 'data:image/png;base64,AAAA' });
    expect(await getSignerDoctor(await tenant('sig2'), d._id)).toBeNull();
    expect(await getSignerByUser(t, account!.id)).toMatchObject({ name: 'Ana Reyes', doctor: { id: d._id } });

    await setDoctorSignature(d._id, null);
    expect(await getDoctorSignature(d._id)).toEqual({ image: null, updatedAt: null });
  });
});

describe('admins', () => {
  it('finds an active admin profile in the clinic, and the login with its role', async () => {
    const t = await tenant('adm');
    const other = await tenant('adm2');
    await db().insert(admins).values({ id: newId(), tenantId: t, firstName: 'A', lastName: 'B', email: 'boss@x.dev' });
    await db().insert(admins).values({ id: newId(), tenantId: t, firstName: 'C', lastName: 'D', email: 'gone@x.dev', status: 'suspended' });
    expect(await hasActiveAdminProfile(' Boss@X.dev ', t)).toBe(true);
    expect(await hasActiveAdminProfile('boss@x.dev', other)).toBe(false);
    expect(await hasActiveAdminProfile('boss@x.dev', null)).toBe(false);
    expect(await hasActiveAdminProfile('gone@x.dev', t)).toBe(false);

    const { role } = await createStandardRole(t, 'admin');
    const id = newId();
    await db().insert(users).values({ id, tenantId: t, name: 'Boss', email: 'boss@x.dev', password: 'x', roleId: role.id });
    expect(await getAccountWithRole(id)).toEqual({ email: 'boss@x.dev', tenantId: t, roleName: 'admin', roleTenantId: t });
    expect(await getAccountWithRole('nope')).toBeNull();
  });
});
