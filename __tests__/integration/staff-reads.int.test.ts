import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { appointments, doctors, patients, patientTenants, roles, tenants, users } from '@/lib/db/schema';
import { appointmentsPerDoctorDay, doctorAppointmentStatusCounts } from '@/lib/data/doctor-stats';
import { chatContacts } from '@/lib/data/chat';
import { clinicPatientIdsAmong } from '@/lib/data/patients';
import { countAllRoles, pingDatabase } from '@/lib/data/install-reset';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[]) {
  const id = newId();
  await db().insert(patients).values({ id, firstName: 'Ana', lastName: 'Reyes', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', phone: '09171234567' });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function doctor(tenantId: string) {
  const id = newId();
  await db().insert(doctors).values({ id, tenantId, firstName: 'Jo', lastName: 'Cruz', email: `${id}@x.dev` });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('doctor appointment counts', () => {
  it('groups by clinic-local day and status', async () => {
    const t = await tenant('alpha');
    const other = await tenant('beta');
    const d1 = await doctor(t);
    const d2 = await doctor(t);
    const p = await patient([t]);
    const at = (iso: string, doctorId: string | null, status: typeof appointments.$inferInsert.status, tenantId = t) => ({
      id: newId(),
      tenantId,
      patientId: p,
      doctorId,
      appointmentDate: new Date(iso),
      appointmentTime: '09:00',
      status,
    });
    await db().insert(appointments).values([
      // 2030-03-04 16:30 UTC is 2030-03-05 00:30 in Manila: counted on the 5th.
      at('2030-03-04T16:30:00Z', d1, 'completed'),
      at('2030-03-05T01:00:00Z', d1, 'cancelled'),
      at('2030-03-05T02:00:00Z', d1, 'no-show'),
      at('2030-03-04T01:00:00Z', d1, 'scheduled'),
      at('2030-03-05T01:00:00Z', d2, 'scheduled'),
      at('2030-03-05T01:00:00Z', null, 'scheduled'),
      at('2030-03-05T01:00:00Z', d1, 'scheduled', other),
      at('2030-04-01T01:00:00Z', d1, 'completed'), // outside the window
    ]);
    const from = new Date('2030-03-03T16:00:00Z');
    const to = new Date('2030-03-05T15:59:59Z');

    const one = await appointmentsPerDoctorDay(t, { from, to, tz: 'Asia/Manila', doctorId: d1.toUpperCase() });
    expect(one.sort((a, b) => a.day.localeCompare(b.day))).toEqual([
      { doctorId: d1, day: '2030-03-04', booked: 1, seen: 0, noShow: 0, cancelled: 0 },
      { doctorId: d1, day: '2030-03-05', booked: 2, seen: 1, noShow: 1, cancelled: 1 },
    ]);

    const all = await appointmentsPerDoctorDay(t, { from, to, tz: 'Asia/Manila' });
    expect(all).toHaveLength(3); // no row for the appointment without a doctor
    expect(all.find((r) => r.doctorId === d2)).toMatchObject({ day: '2030-03-05', booked: 1 });
    expect(await appointmentsPerDoctorDay(t, { from, to, tz: 'Asia/Manila', doctorId: 'nope' })).toEqual([]);

    expect(await doctorAppointmentStatusCounts(t, d1, {})).toEqual({ completed: 2, cancelled: 1, 'no-show': 1, scheduled: 1 });
    expect(await doctorAppointmentStatusCounts(t, d1, { start: from, end: to })).toEqual({ completed: 1, cancelled: 1, 'no-show': 1, scheduled: 1 });
  });
});

describe('chat contacts', () => {
  it('lists active colleagues by name with their role label, searched', async () => {
    const t = await tenant('alpha');
    const other = await tenant('beta');
    const [role] = await db().insert(roles).values({ id: newId(), name: 'doctor', displayName: 'Doctor', tenantId: t }).returning();
    const [otherRole] = await db().insert(roles).values({ id: newId(), name: 'doctor', displayName: 'Doctor', tenantId: other }).returning();
    const me = newId();
    const mk = (id: string, name: string, extra: Partial<typeof users.$inferInsert> = {}) => ({
      id,
      tenantId: t,
      roleId: role.id,
      name,
      email: `${id}@x.dev`,
      password: 'x',
      ...extra,
    });
    const ben = newId();
    const zoe = newId();
    await db().insert(users).values([
      mk(me, 'Me Myself'),
      mk(zoe, 'Zoe 100%'),
      mk(ben, 'Ben Cruz'),
      mk(newId(), 'Gone Away', { status: 'inactive' }),
      mk(newId(), 'Other Clinic', { tenantId: other, roleId: otherRole.id }),
    ]);

    const all = await chatContacts(t, me, '', 25);
    expect(all.map((u) => u.name)).toEqual(['Ben Cruz', 'Zoe 100%']);
    expect(all[0]).toMatchObject({ id: ben, roleLabel: 'Doctor', roleName: 'doctor' });
    expect((await chatContacts(t, me, '100%', 25)).map((u) => u.id)).toEqual([zoe]);
    expect(await chatContacts(t, me, '%', 25)).toHaveLength(1); // a literal %, not a wildcard
    expect(await chatContacts(t, me, '', 1)).toHaveLength(1);
  });
});

describe('small staff reads', () => {
  it('tells which patients belong to the clinic', async () => {
    const t = await tenant('alpha');
    const other = await tenant('beta');
    const mine = await patient([t]);
    const theirs = await patient([other]);
    const both = await patient([other, t]);
    const owned = await clinicPatientIdsAmong(t, [mine.toUpperCase(), theirs, both, 'junk']);
    expect([...owned].sort()).toEqual([mine, both].sort());
    expect(await clinicPatientIdsAmong(t, [])).toEqual(new Set());
  });

  it('pings the database and counts roles for the install wizard', async () => {
    await expect(pingDatabase()).resolves.toBeUndefined();
    expect(await countAllRoles()).toBe(0);
    const t = await tenant('alpha');
    await db().insert(roles).values({ id: newId(), name: 'admin', displayName: 'Admin', tenantId: t });
    expect(await countAllRoles()).toBe(1);
  });
});
