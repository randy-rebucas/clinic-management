import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { appointments, doctors, patients, patientTenants, queues, specializations, tenants, visits } from '@/lib/db/schema';
import {
  AppointmentInputError,
  SlotTakenError,
  apiListAppointments,
  appointmentDayCounts,
  countAppointmentsCreated,
  countPendingOnlineRequests,
  createAppointment,
  deleteAppointment,
  doctorsBookedTimes,
  ensureTeleconsultRoom,
  getAppointment,
  listAppointments,
  nextAppointmentCode,
  nextWalkInNumber,
  setOpenAppointmentStatus,
  updateAppointment,
} from '@/lib/data/appointments';
import { findDoctorConflict } from '@/lib/appointment-booking';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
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
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function doctor(tenantId: string, extra: Partial<typeof doctors.$inferInsert> = {}) {
  const id = newId();
  await db().insert(doctors).values({ id, tenantId, firstName: 'Jo', lastName: 'Cruz', email: `${id}@x.dev`, ...extra });
  return id;
}

const day = new Date('2030-03-04T00:00:00Z');

beforeEach(resetDb);
afterAll(closeDb);

describe('creating and reading', () => {
  it('stores the appointment and reads it back in the lean shape, populated for this clinic', async () => {
    const t = await tenant('apt');
    const spec = newId();
    await db().insert(specializations).values({ id: spec, name: 'Pediatrics' });
    const d = await doctor(t, { specializationId: spec });
    const p = await patient([t], { email: 'ana@x.dev' });

    const row = await createAppointment(t, {
      patientId: p,
      doctorId: d,
      appointmentDate: day,
      appointmentTime: '09:00',
      appointmentCode: await nextAppointmentCode(t),
      modality: 'teleconsult',
      notes: '',
    });
    expect(row.appointmentCode).toBe('APT-000001');
    expect(row.teleconsultRoomName).toMatch(/^mcs-/);

    const doc = await getAppointment(t, row.id.toUpperCase());
    expect(doc).toMatchObject({
      _id: row.id,
      status: 'scheduled',
      duration: 30,
      isWalkIn: false,
      notes: '',
      patient: { _id: p, firstName: 'Ana', lastName: 'Reyes', email: 'ana@x.dev', phone: '09171234567' },
      doctor: { _id: d, firstName: 'Jo', lastName: 'Cruz', specializationId: { _id: spec, name: 'Pediatrics' } },
      teleconsult: { roomName: row.teleconsultRoomName },
    });
    expect(doc).not.toHaveProperty('room');
    expect(doc).not.toHaveProperty('teleconsultRoomName');
  });

  it('populates null for a patient or doctor that is not this clinic\'s', async () => {
    const t = await tenant('pop');
    const other = await tenant('pop2');
    const foreignDoctor = await doctor(other);
    const p = await patient([other]);
    const row = await createAppointment(t, { patientId: p, doctorId: foreignDoctor, appointmentDate: day, appointmentTime: '10:00' });
    const doc = await getAppointment(t, row.id);
    expect(doc).toMatchObject({ patient: null, doctor: null });
    expect(await getAppointment(other, row.id)).toBeNull();
  });

  it('refuses what Mongoose refused', async () => {
    const t = await tenant('val');
    const p = await patient([t]);
    const d = await doctor(t);
    await expect(createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day })).rejects.toBeInstanceOf(AppointmentInputError);
    await expect(createAppointment(t, { patientId: p, scheduledAt: day })).rejects.toBeInstanceOf(AppointmentInputError);
    await expect(
      createAppointment(t, { patientId: p, doctorId: d, scheduledAt: day, duration: 300 })
    ).rejects.toBeInstanceOf(AppointmentInputError);
  });

  it('refuses a second active booking of the same doctor slot; a walk-in or a cancelled one is fine', async () => {
    const t = await tenant('slot');
    const p = await patient([t]);
    const d = await doctor(t);
    const base = { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: '09:00' };
    const first = await createAppointment(t, base);
    await expect(createAppointment(t, base)).rejects.toBeInstanceOf(SlotTakenError);
    await createAppointment(t, { ...base, isWalkIn: true });
    await createAppointment(t, { ...base, status: 'cancelled' });

    const second = await createAppointment(t, { ...base, appointmentTime: '10:00' });
    await expect(updateAppointment(t, second.id, { appointmentTime: '09:00' })).rejects.toBeInstanceOf(SlotTakenError);
    await updateAppointment(t, first.id, { status: 'cancelled' });
    const moved = await updateAppointment(t, second.id, { appointmentTime: '09:00' });
    expect(moved?.after.appointmentTime).toBe('09:00');
  });
});

describe('conflicts, lists and counts', () => {
  it('finds overlapping active appointments of the doctor on the clinic day', async () => {
    const t = await tenant('conf');
    const p = await patient([t]);
    const d = await doctor(t);
    const a = await createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: '09:00', duration: 60 });
    await createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: '13:00', status: 'cancelled' });

    const conflict = await findDoctorConflict({ tenantId: t, doctorId: d, appointmentDate: '2030-03-04', appointmentTime: '09:30', tz: 'UTC' });
    expect(conflict?.id).toBe(a.id);
    expect(await findDoctorConflict({ tenantId: t, doctorId: d, appointmentDate: '2030-03-04', appointmentTime: '10:00', tz: 'UTC' })).toBeNull();
    expect(await findDoctorConflict({ tenantId: t, doctorId: d, appointmentDate: '2030-03-04', appointmentTime: '13:00', tz: 'UTC' })).toBeNull();
    expect(
      await findDoctorConflict({ tenantId: t, doctorId: d, appointmentDate: '2030-03-04', appointmentTime: '09:30', tz: 'UTC', excludeId: a.id })
    ).toBeNull();
    expect(await doctorsBookedTimes(t, [d], day, new Date(day.getTime() + 86_399_999))).toHaveLength(1);
  });

  it('lists by date then time with undated first, filters, and counts per day', async () => {
    const t = await tenant('list');
    const p = await patient([t]);
    const d = await doctor(t);
    const later = await createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: '11:00' });
    const earlier = await createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: '08:00', isWalkIn: true });
    const undated = await createAppointment(t, { patientId: p, doctorId: d, scheduledAt: day, status: 'cancelled' });

    const all = await listAppointments(t, { limit: 10, offset: 0 });
    expect(all.total).toBe(3);
    expect(all.rows.map((r) => r._id)).toEqual([undated.id, earlier.id, later.id]);

    const walkIns = await listAppointments(t, { isWalkIn: true, limit: 10, offset: 0 });
    expect(walkIns.rows.map((r) => r._id)).toEqual([earlier.id]);
    const none = await listAppointments(t, { statuses: [], limit: 10, offset: 0 });
    expect(none.total).toBe(0);
    const cancelled = await listAppointments(t, { statuses: ['cancelled'], limit: 10, offset: 0 });
    expect(cancelled.rows.map((r) => r._id)).toEqual([undated.id]);

    expect(await appointmentDayCounts(t, { start: day, end: new Date('2030-03-31T00:00:00Z'), tz: 'Asia/Manila' })).toEqual([
      { date: '2030-03-04', booked: 2, walkIns: 1, cancelled: 0 },
    ]);
    expect(await countAppointmentsCreated(t, new Date(Date.now() - 60_000))).toBe(3);
  });

  it('counts pending online requests by the submitted phone line', async () => {
    const t = await tenant('pend');
    const p = await patient([t]);
    const d = await doctor(t);
    const note = (phone: string) => ['Online booking request.', 'Submitted name: Ana Reyes', `Submitted phone: ${phone}`].join('\n');
    await createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: '09:00', status: 'pending', notes: note('+639171234567') });
    await createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: '10:00', status: 'pending', notes: note('+6391712345678') });
    await createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: '11:00', status: 'scheduled', notes: note('+639171234567') });
    expect(await countPendingOnlineRequests(t, '+639171234567')).toBe(1);
  });

  it('pages the REST API newest id first', async () => {
    const t = await tenant('api');
    const p = await patient([t]);
    const d = await doctor(t);
    const ids: string[] = [];
    for (const time of ['09:00', '10:00', '11:00']) ids.push((await createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: time })).id);
    const sorted = [...ids].sort().reverse();
    const page1 = await apiListAppointments(t, { take: 2 });
    expect(page1.map((a) => a._id)).toEqual(sorted.slice(0, 2));
    const page2 = await apiListAppointments(t, { before: page1[1]._id, take: 2 });
    expect(page2.map((a) => a._id)).toEqual(sorted.slice(2));
    expect(page1[0]).toMatchObject({ patient: p, doctor: d });
  });
});

describe('numbers and codes', () => {
  it('codes continue after the highest APT code; walk-in numbers per clinic day', async () => {
    const t = await tenant('codes');
    const p = await patient([t]);
    const d = await doctor(t);
    await createAppointment(t, { patientId: p, doctorId: d, scheduledAt: day, appointmentCode: 'APT-000041' });
    expect(await nextAppointmentCode(t)).toBe('APT-000042');

    await createAppointment(t, { patientId: p, doctorId: d, appointmentDate: day, appointmentTime: '08:00', isWalkIn: true, queueNumber: 7 });
    const dayRange = { key: '2030-03-04', start: day, end: new Date(day.getTime() + 86_399_999) };
    expect(await nextWalkInNumber(t, dayRange)).toBe(8);
    expect(await nextWalkInNumber(t, dayRange)).toBe(9);
    const next = new Date(day.getTime() + 86_400_000);
    expect(await nextWalkInNumber(t, { key: '2030-03-05', start: next, end: new Date(next.getTime() + 86_399_999) })).toBe(1);
  });
});

describe('status, video room and delete', () => {
  it('confirm links change only open appointments, once', async () => {
    const t = await tenant('conf-link');
    const p = await patient([t]);
    const d = await doctor(t);
    const a = await createAppointment(t, { patientId: p, doctorId: d, scheduledAt: day, status: 'pending' });
    expect(await setOpenAppointmentStatus(a.id, 'confirmed', t)).toEqual({ outcome: 'changed', previous: 'pending' });
    expect(await setOpenAppointmentStatus(a.id, 'confirmed')).toEqual({ outcome: 'unchanged', previous: 'confirmed' });
    expect(await setOpenAppointmentStatus(a.id, 'cancelled', t)).toEqual({ outcome: 'changed', previous: 'confirmed' });
    expect(await setOpenAppointmentStatus(a.id, 'confirmed', t)).toEqual({ outcome: 'closed', current: 'cancelled' });
    expect(await setOpenAppointmentStatus(a.id, 'confirmed', await tenant('elsewhere'))).toBeNull();
  });

  it('gives a video visit one room; switching an update to video adds one', async () => {
    const t = await tenant('video');
    const p = await patient([t]);
    const d = await doctor(t);
    const a = await createAppointment(t, { patientId: p, doctorId: d, scheduledAt: day });
    const room = await ensureTeleconsultRoom(t, a.id);
    expect(room).toMatch(/^mcs-/);
    expect(await ensureTeleconsultRoom(t, a.id)).toBe(room);

    const b = await createAppointment(t, { patientId: p, doctorId: d, scheduledAt: day });
    const saved = await updateAppointment(t, b.id, { modality: 'teleconsult' });
    expect(saved?.before.teleconsultRoomName).toBeNull();
    expect(saved?.after.teleconsultRoomName).toMatch(/^mcs-/);
  });

  it('delete clears the links that pointed at the appointment', async () => {
    const t = await tenant('del');
    const p = await patient([t]);
    const d = await doctor(t);
    const a = await createAppointment(t, { patientId: p, doctorId: d, scheduledAt: day });
    const child = await createAppointment(t, { patientId: p, doctorId: d, scheduledAt: day, recurringParentId: a.id });
    const q = newId();
    await db().insert(queues).values({ id: q, tenantId: t, queueType: 'appointment', patientId: p, appointmentId: a.id, patientName: 'Ana' });
    const v = newId();
    await db().insert(visits).values({ id: v, tenantId: t, patientId: p, followUpAppointmentId: a.id });

    expect(await deleteAppointment(await tenant('not-mine'), a.id)).toBe(false);
    expect(await deleteAppointment(t, a.id)).toBe(true);
    const [qRow] = await db().select().from(queues).where(eq(queues.id, q));
    const [vRow] = await db().select().from(visits).where(eq(visits.id, v));
    const [cRow] = await db().select().from(appointments).where(eq(appointments.id, child.id));
    expect(qRow.appointmentId).toBeNull();
    expect(vRow.followUpAppointmentId).toBeNull();
    expect(cRow.recurringParentId).toBeNull();
  });
});
