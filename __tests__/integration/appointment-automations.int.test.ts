import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { appointments, doctors, patients, patientTenants, roles, tenants, users, visits, waitlistEntries } from '@/lib/db/schema';
import {
  appointmentsAwaitingInsuranceCheck,
  appointmentsDueReminder,
  claimAppointmentReminder,
  createAppointment,
  createRecurringOccurrence,
  doctorCalendarAppointments,
  markInsuranceChecked,
  nextAppointmentCode,
  noShowCountsByPatient,
  settleAppointmentReminder,
  upcomingAppointmentsByPhone,
} from '@/lib/data/appointments';
import { bookFollowUpAppointment, claimFollowUpReminder, createVisit, settleFollowUpReminder } from '@/lib/data/visits';
import {
  bookWaitlistFill,
  claimCancellationForWaitlist,
  claimWaitlistEntry,
  hasWaitingEntries,
  releaseWaitlistEntry,
  removeWaitingEntries,
  upsertWaitingEntry,
} from '@/lib/data/waitlist';
import { addToWaitlist } from '@/lib/automations/waitlist-management';
import { assignIfUnassigned, assignableDoctors, closedVisitsWithProviders } from '@/lib/data/assignment';
import { getTenantZone, listActiveTenantZones } from '@/lib/data/tenants';
import { tenantStaffByRole } from '@/lib/data/users';
import { calendarFeedOwner } from '@/lib/data/doctors';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string, extra: Partial<typeof tenants.$inferInsert> = {}) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain, ...extra });
  return id;
}

async function patient(clinics: string[], phone = '09171234567') {
  const id = newId();
  await db().insert(patients).values({ id, firstName: 'Ana', lastName: 'Reyes', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', phone });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function doctor(tenantId: string) {
  const id = newId();
  await db().insert(doctors).values({ id, tenantId, firstName: 'Jo', lastName: 'Cruz', email: `${id}@x.dev` });
  return id;
}

const roleOf = new Map<string, string>();
async function login(tenantId: string, extra: Partial<typeof users.$inferInsert> = {}, roleName: (typeof roles.$inferInsert)['name'] = 'doctor') {
  const key = `${tenantId}:${roleName}`;
  let roleId = roleOf.get(key);
  if (!roleId) {
    roleId = newId();
    await db().insert(roles).values({ id: roleId, name: roleName, displayName: roleName, tenantId });
    roleOf.set(key, roleId);
  }
  const id = newId();
  await db().insert(users).values({ id, name: 'Dr. Jo', email: `${id}@x.dev`, password: 'x', tenantId, roleId, ...extra });
  return id;
}

const doctorOf = new Map<string, string>();
async function appt(tenantId: string, values: Partial<typeof appointments.$inferInsert> & { patientId: string }) {
  let doctorId = values.doctorId ?? (values.providerId ? undefined : doctorOf.get(tenantId));
  if (!doctorId && !values.providerId) {
    doctorId = await doctor(tenantId);
    doctorOf.set(tenantId, doctorId);
  }
  return createAppointment(tenantId, {
    doctorId,
    appointmentDate: new Date('2030-03-04T01:00:00Z'),
    appointmentTime: '09:00',
    appointmentCode: await nextAppointmentCode(tenantId),
    ...values,
  });
}

const dayStart = new Date('2030-03-04T00:00:00Z');
const dayEnd = new Date('2030-03-04T23:59:59Z');

beforeEach(() => {
  roleOf.clear();
  doctorOf.clear();
  return resetDb();
});
afterAll(closeDb);

describe('reminder claims', () => {
  it('claims an appointment reminder once, and a settled-unsent claim can be taken again', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const a = await appt(t, { patientId: p, status: 'confirmed' });

    expect((await appointmentsDueReminder(t, dayStart, dayEnd, 10)).map((x) => x._id)).toEqual([a.id]);
    expect(await claimAppointmentReminder(t, a.id)).toBe(true);
    expect(await claimAppointmentReminder(t, a.id)).toBe(false);
    await settleAppointmentReminder(t, a.id, false);
    expect(await claimAppointmentReminder(t, a.id)).toBe(true);
    await settleAppointmentReminder(t, a.id, true);
    expect(await claimAppointmentReminder(t, a.id)).toBe(false);
    expect(await appointmentsDueReminder(t, dayStart, dayEnd, 10)).toEqual([]);
    // Another clinic can't claim it.
    expect(await claimAppointmentReminder(await tenant('b'), a.id)).toBe(false);
  });

  it('claims a follow-up reminder once', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const u = await login(t);
    const v = await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-03-01T01:00:00Z', followUpDate: '2030-03-04T01:00:00Z' });
    expect(await claimFollowUpReminder(t, v.id)).toBe(true);
    expect(await claimFollowUpReminder(t, v.id)).toBe(false);
    await settleFollowUpReminder(t, v.id, true);
    const [row] = await db().select().from(visits).where(eq(visits.id, v.id));
    expect(row.followUpReminderSent).toBe(true);
    expect(row.followUpReminderClaimedAt).toBeNull();
  });
});

describe('policies and checks', () => {
  it('counts no-shows per patient since a date', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    await appt(t, { patientId: p, status: 'no-show', appointmentTime: '09:00' });
    await appt(t, { patientId: p, status: 'no-show', appointmentTime: '10:00' });
    await appt(t, { patientId: p, status: 'completed', appointmentTime: '11:00' });
    // Counted by when they were marked (updatedAt), not the appointment day.
    const counts = await noShowCountsByPatient(t, new Date(Date.now() - 60_000), 10);
    expect(counts).toEqual([{ patientId: p, count: 2, last: expect.any(Date) }]);
    expect(await noShowCountsByPatient(t, new Date(Date.now() + 60_000), 10)).toEqual([]);
  });

  it('marks an insurance check once and returns the patient', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const a = await appt(t, { patientId: p, status: 'scheduled' });
    expect(await appointmentsAwaitingInsuranceCheck(t, dayStart, dayEnd, 10)).toEqual([a.id]);
    expect(await markInsuranceChecked(t, a.id)).toBe(p);
    expect(await markInsuranceChecked(t, a.id)).toBeNull();
    expect(await appointmentsAwaitingInsuranceCheck(t, dayStart, dayEnd, 10)).toEqual([]);
  });
});

describe('recurring occurrences', () => {
  it('creates the next occurrence once, with a code, even when two runs race', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const parent = await appt(t, { patientId: p, status: 'completed', notes: 'recurring weekly' });
    const window = { ymd: '2030-03-11', dayStart: new Date('2030-03-11T00:00:00Z'), dayEnd: new Date('2030-03-11T23:59:59Z') };
    const values = { patientId: p, doctorId: parent.doctorId, appointmentDate: new Date('2030-03-11T01:00:00Z'), appointmentTime: '09:00', status: 'scheduled' as const };

    const [x, y] = await Promise.all([createRecurringOccurrence(t, parent.id, window, values), createRecurringOccurrence(t, parent.id, window, values)]);
    const made = [x, y].filter(Boolean);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ recurringParentId: parent.id, recurringOccurrenceDate: '2030-03-11', appointmentCode: 'APT-000002' });
  });
});

describe('follow-up booking', () => {
  it('creates the follow-up for the provider\'s doctor once, then reports it booked', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const d = await doctor(t);
    const u = await login(t, { doctorProfileId: d });
    const v = await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-02-25T01:00:00Z', followUpDate: '2030-03-04T01:00:00Z' });
    const values = { appointmentDate: new Date('2030-03-04T01:00:00Z'), appointmentTime: '09:00', status: 'scheduled' as const };

    const first = await bookFollowUpAppointment(t, v.id, dayStart, dayEnd, values);
    expect(first?.outcome).toBe('created');
    const created = (first as any).appointment;
    expect(created).toMatchObject({ patientId: p, doctorId: d, providerId: u });
    const [visit] = await db().select().from(visits).where(eq(visits.id, v.id));
    expect(visit.followUpAppointmentId).toBe(created.id);
    expect(await bookFollowUpAppointment(t, v.id, dayStart, dayEnd, values)).toEqual({ outcome: 'already-booked' });
  });

  it('links an appointment the patient already has that day', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    const existing = await appt(t, { patientId: p, status: 'confirmed' });
    const u = await login(t);
    const v = await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-02-25T01:00:00Z', followUpDate: '2030-03-04T01:00:00Z' });
    expect(await bookFollowUpAppointment(t, v.id, dayStart, dayEnd, {})).toEqual({ outcome: 'existing', appointmentId: existing.id });
    expect(await bookFollowUpAppointment(await tenant('b'), v.id, dayStart, dayEnd, {})).toBeNull();
  });
});

describe('waitlist', () => {
  it('rounds a fractional priority instead of failing', async () => {
    const t = await tenant('wl-prio');
    const p = await patient([t]);
    expect(await addToWaitlist(p, { tenantId: t, priority: 1.5 })).toMatchObject({ success: true });
    expect(await db().select({ priority: waitlistEntries.priority }).from(waitlistEntries)).toEqual([{ priority: 2 }]);
  });

  it('keeps one waiting entry per patient, claims the best match and books the slot', async () => {
    const t = await tenant('a');
    const d = await doctor(t);
    const other = await doctor(t);
    const cancelling = await patient([t]);
    const low = await patient([t]);
    const high = await patient([t]);
    const wrongDoctor = await patient([t]);

    const first = await upsertWaitingEntry(t, low, { priority: 1 });
    const again = await upsertWaitingEntry(t, low, { priority: 2 });
    expect(again.id).toBe(first.id);
    expect(again.priority).toBe(2);
    await upsertWaitingEntry(t, high, { priority: 5, doctorId: d });
    await upsertWaitingEntry(t, wrongDoctor, { priority: 9, doctorId: other });
    await upsertWaitingEntry(t, cancelling, { priority: 10 });
    expect(await hasWaitingEntries(t)).toBe(true);

    const cancelled = await appt(t, { patientId: cancelling, doctorId: d, status: 'cancelled' });
    expect(await claimCancellationForWaitlist(t, cancelled.id)).toBe(true);
    expect(await claimCancellationForWaitlist(t, cancelled.id)).toBe(false);

    const slot = { patientId: cancelling, doctorId: d, start: cancelled.appointmentDate! };
    const entry = (await claimWaitlistEntry(t, slot))!;
    expect(entry.patientId).toBe(high);
    expect(entry.status).toBe('filled');

    // A claim that can't be booked goes back on the list.
    await releaseWaitlistEntry(entry.id, 'waiting');
    const again2 = (await claimWaitlistEntry(t, slot))!;
    expect(again2.id).toBe(entry.id);

    // The cancelled row still holds the slot unique index only while active; it's cancelled, so rebook it.
    const booked = await bookWaitlistFill(t, entry.id, cancelled.id, {
      patientId: high,
      doctorId: d,
      appointmentDate: cancelled.appointmentDate,
      appointmentTime: cancelled.appointmentTime,
      status: 'scheduled',
    });
    const [e] = await db().select().from(waitlistEntries).where(eq(waitlistEntries.id, entry.id));
    expect(e.filledAppointmentId).toBe(booked.id);
    const [c] = await db().select().from(appointments).where(eq(appointments.id, cancelled.id));
    expect(c.waitlistFilledById).toBe(booked.id);

    expect(await removeWaitingEntries(t, low)).toBe(true);
    expect(await removeWaitingEntries(t, low)).toBe(false);
  });
});

describe('smart assignment', () => {
  it('lists doctors with their login, counts past visits, and assigns only an unassigned appointment', async () => {
    const t = await tenant('a');
    const d = await doctor(t);
    const u = await login(t, { doctorProfileId: d });
    const p = await patient([t]);
    await createVisit(t, { patient: p, provider: u, contentAuthor: u, date: '2030-01-01T01:00:00Z', status: 'closed' });

    expect(await assignableDoctors(t, 10)).toEqual([expect.objectContaining({ _id: d, userId: u })]);
    expect(await closedVisitsWithProviders(t, p, [u])).toEqual(new Map([[u, 1]]));

    // Unassigned appointments are legacy rows (createAppointment needs a doctor or provider).
    const a = { id: newId() };
    await db().insert(appointments).values({ id: a.id, tenantId: t, patientId: p, appointmentDate: dayStart, appointmentTime: '09:00', status: 'scheduled' });
    expect(await assignIfUnassigned(t, a.id, d, u)).toBe(true);
    expect(await assignIfUnassigned(t, a.id, d, u)).toBe(false);
  });
});

describe('tenants, staff and lookups', () => {
  it('lists active clinics with their zone and finds staff by role', async () => {
    const t = await tenant('a', { settings: { timezone: 'Asia/Tokyo' } as any });
    await tenant('off', { status: 'suspended' } as any);
    expect((await listActiveTenantZones()).map((z) => [z.id, z.timezone])).toEqual([[t, 'Asia/Tokyo']]);
    expect(await getTenantZone(t)).toMatchObject({ id: t, name: 'a', timezone: 'Asia/Tokyo' });

    const admin = await login(t, {}, 'admin');
    await login(t, {}, 'doctor');
    expect((await tenantStaffByRole(t, ['admin'])).map((s) => s._id)).toEqual([admin]);
  });

  it('finds active appointments by phone only where the patient belongs to the clinic', async () => {
    const t = await tenant('a');
    const elsewhere = await tenant('b');
    const p = await patient([t], '+639170000001');
    const a = await appt(t, { patientId: p, status: 'scheduled' });
    await appt(elsewhere, { patientId: p, status: 'scheduled' });
    await appt(t, { patientId: p, status: 'cancelled', appointmentTime: '10:00' });

    const found = await upcomingAppointmentsByPhone(['+639170000001'], dayStart, dayEnd);
    expect(found.map((r) => r.id)).toEqual([a.id]);
    expect(found[0]).toMatchObject({ patientFirstName: 'Ana', patientLastName: 'Reyes' });
  });

  it('resolves a calendar feed owner and their non-cancelled appointments', async () => {
    const t = await tenant('a');
    const d = await doctor(t);
    expect(await calendarFeedOwner(d)).toBeNull(); // no login yet
    await login(t, { doctorProfileId: d, sessionVersion: 3 });
    expect(await calendarFeedOwner(d.toUpperCase())).toMatchObject({ tenantId: t, sessionVersion: 3, userStatus: 'active', firstName: 'Jo' });

    const p = await patient([t]);
    const a = await appt(t, { patientId: p, doctorId: d, status: 'scheduled' });
    await appt(t, { patientId: p, doctorId: d, status: 'cancelled', appointmentTime: '10:00' });
    const feed = await doctorCalendarAppointments(t, d, dayStart, dayEnd);
    expect(feed.map((x) => x._id)).toEqual([a.id]);
    expect(feed[0].patient).toMatchObject({ firstName: 'Ana', lastName: 'Reyes' });
  });
});
