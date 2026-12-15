import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  appointments,
  doctors,
  documentRequests,
  invoicePayments,
  invoices,
  labResults,
  patientMessages,
  patients,
  patientTenants,
  prescriptions,
  queues,
  roles,
  rooms,
  specializations,
  tenants,
  users,
  visits,
  waitlistEntries,
} from '@/lib/db/schema';
import { createAppointment } from '@/lib/data/appointments';
import { insertQueueEntry } from '@/lib/data/queue';
import { upsertWaitingEntry } from '@/lib/data/waitlist';
import {
  DocumentRequestPendingError,
  activeDoctorById,
  activeDoctorUserIds,
  addReadNotificationIds,
  arrivableAppointmentToday,
  bookableDoctors,
  bookingDoc,
  cancelDocumentRequest,
  cancelPatientAppointment,
  certifiableVisit,
  countPendingAppointmentsOf,
  createPatientDocumentRequest,
  isSlotIndexViolation,
  livePatientQueueRow,
  markQueueCheckedIn,
  notificationFeedRecords,
  ownedDocumentRequestDoc,
  patientAppointment,
  patientAppointmentPage,
  patientAppointmentRow,
  patientDocumentRequests,
  patientHasAppointmentAt,
  patientQueueDoc,
  patientWaitlist,
  pendingDocumentRequestExists,
  readNotificationIdsOf,
  removeWaitlistEntry,
  reschedulePatientAppointment,
  setReadNotificationIds,
  waitingEntriesOf,
} from '@/lib/data/patient-app-schedule';
import { resetDb } from './db';

const db = () => getDb();

async function tenant() {
  const id = newId();
  await db().insert(tenants).values({ id, name: `Clinic ${id.slice(-4)}`, subdomain: `t${id.slice(-8)}` });
  return id;
}

async function patient(tenantIds: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({ id, firstName: 'Ana', lastName: 'Reyes', phone: '09170000000', dateOfBirth: new Date('1990-01-01T00:00:00Z'), sex: 'female', ...extra });
  if (tenantIds.length) await db().insert(patientTenants).values(tenantIds.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function doctor(tenantId: string, extra: Partial<typeof doctors.$inferInsert> = {}) {
  const id = newId();
  await db().insert(doctors).values({ id, tenantId, firstName: 'Jose', lastName: 'Cruz', email: `${id}@x.dev`, ...extra });
  return id;
}

async function appointment(tenantId: string, patientId: string, values: Partial<typeof appointments.$inferInsert> = {}) {
  const row = await createAppointment(tenantId, {
    patientId,
    doctorId: values.doctorId ?? (await doctor(tenantId)),
    appointmentDate: new Date('2030-03-04T00:00:00Z'),
    appointmentTime: '09:00',
    status: 'scheduled',
    ...values,
  });
  return row;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('patient appointments', () => {
  it('lists own appointments in scope, newest day first, without staff notes, the doctor populated across clinics', async () => {
    const a = await tenant();
    const b = await tenant();
    const me = await patient([a, b]);
    const other = await patient([a]);
    const [spec] = await db().insert(specializations).values({ id: newId(), name: 'Pediatrics' }).returning();
    const docB = await doctor(b, { specializationId: spec.id });

    const older = await appointment(a, me, { appointmentDate: new Date('2030-03-01T00:00:00Z'), notes: 'staff only', createdById: null });
    const newer = await appointment(b, me, { doctorId: docB, appointmentDate: new Date('2030-03-05T00:00:00Z') });
    const undated = await appointment(a, me, { appointmentDate: null, appointmentTime: null, scheduledAt: new Date('2030-04-01T00:00:00Z') });
    await appointment(a, other);

    const page = await patientAppointmentPage({ patientIds: [me], tenantIds: [a, b] }, { skip: 0, limit: 10 });
    expect(page.total).toBe(3);
    // Mongo's descending sort put a missing appointmentDate last.
    expect(page.docs.map((d) => d._id)).toEqual([newer.id, older.id, undated.id]);
    expect(page.docs[1]).not.toHaveProperty('notes');
    expect(page.docs[1]).not.toHaveProperty('createdBy');
    expect(page.docs[0]).toMatchObject({ patient: me, tenantId: b, doctor: { _id: docB, firstName: 'Jose', lastName: 'Cruz', specializationId: { _id: spec.id, name: 'Pediatrics' } } });
    expect(page.docs[1].doctor).not.toHaveProperty('specializationId');

    const narrowed = await patientAppointmentPage({ patientIds: [me], tenantIds: [a] }, { status: 'scheduled', skip: 1, limit: 1 });
    expect(narrowed.total).toBe(2);
    expect(narrowed.docs).toHaveLength(1);
    expect((await patientAppointmentPage({ patientIds: [me], tenantIds: [] }, { skip: 0, limit: 10 })).total).toBe(0);

    expect(await patientAppointment({ patientIds: [me], tenantIds: null }, older.id)).toMatchObject({ _id: older.id });
    expect(await patientAppointment({ patientIds: [other], tenantIds: null }, older.id)).toBeNull();
    expect(await patientAppointment({ patientIds: [me], tenantIds: [b] }, older.id)).toBeNull();
  });

  it('booking reads: doctors, clashes, pending count and the booked view', async () => {
    const a = await tenant();
    const b = await tenant();
    const me = await patient([a]);
    const doc = await doctor(a, { schedule: [{ dayOfWeek: 1, startTime: '09:00', endTime: '17:00' }] as any });
    await doctor(a, { status: 'inactive' });
    const docB = await doctor(b);

    expect(await activeDoctorById(doc.toUpperCase())).toMatchObject({ _id: doc, tenantId: a, status: 'active' });
    expect(await activeDoctorById(doc, b)).toBeNull();
    const list = await bookableDoctors(a);
    expect(list.map((d) => d._id)).toEqual([doc]);
    expect(list[0]).toMatchObject({ firstName: 'Jose', schedule: [{ dayOfWeek: 1 }] });
    expect(list[0]).not.toHaveProperty('specializationId');

    const row = await appointment(a, me, { doctorId: doc, status: 'pending' });
    const day = { start: new Date('2030-03-03T16:00:00Z'), end: new Date('2030-03-04T15:59:59Z') };
    expect(await patientHasAppointmentAt(a, me, day, '09:00')).toBe(true);
    expect(await patientHasAppointmentAt(a, me, day, '09:00', row.id)).toBe(false);
    expect(await patientHasAppointmentAt(a, me, day, '10:00')).toBe(false);
    expect(await countPendingAppointmentsOf(a, me)).toBe(1);

    const view = await bookingDoc(row);
    expect(view).toMatchObject({ _id: row.id, patient: { _id: me, firstName: 'Ana', phone: '09170000000' }, doctor: { _id: doc } });
    // Another clinic's doctor on the row: the populate's tenant match leaves it null.
    const odd = await appointment(a, me, { doctorId: docB, appointmentTime: '11:00' });
    expect((await bookingDoc(odd)).doctor).toBeNull();
  });

  it('cancels and reschedules only while unchanged, freeing reminders, refusing a taken slot', async () => {
    const a = await tenant();
    const me = await patient([a]);
    const other = await patient([a]);
    const doc = await doctor(a);
    const role = newId();
    await db().insert(roles).values({ id: role, name: 'doctor', displayName: 'Doctor', tenantId: a });
    const login = newId();
    await db().insert(users).values({ id: login, tenantId: a, roleId: role, name: 'Dr', email: `${login}@x.dev`, password: 'x', doctorProfileId: doc });
    expect(await activeDoctorUserIds(a, doc)).toEqual([login]);

    const row = await appointment(a, me, { doctorId: doc, status: 'confirmed', notes: 'Staff note' });
    await db().update(appointments).set({ reminderSentAt: new Date() }).where(eq(appointments.id, row.id));
    expect(await patientAppointmentRow([me], [a], row.id)).toMatchObject({ id: row.id });
    expect(await patientAppointmentRow([me], [], row.id)).toBeNull();
    expect(await patientAppointmentRow([other], [a], row.id)).toBeNull();

    const moved = await reschedulePatientAppointment(
      a,
      row.id,
      { appointmentDate: row.appointmentDate!, appointmentTime: '09:00' },
      { appointmentDate: new Date('2030-03-05T00:00:00Z'), appointmentTime: '10:00', note: 'Rescheduled by patient' }
    );
    expect(moved).toMatchObject({ status: 'pending', appointmentTime: '10:00', reminderSentAt: null, notes: 'Staff note\nRescheduled by patient' });
    // A second device with the old slot: changed meanwhile.
    expect(
      await reschedulePatientAppointment(a, row.id, { appointmentDate: row.appointmentDate!, appointmentTime: '09:00' }, { appointmentDate: new Date('2030-03-06T00:00:00Z'), appointmentTime: '10:00', note: 'x' })
    ).toBeNull();

    // Someone else holds 11:00 with this doctor that day.
    await appointment(a, other, { doctorId: doc, appointmentDate: new Date('2030-03-05T00:00:00Z'), appointmentTime: '11:00' });
    const error = await reschedulePatientAppointment(
      a,
      row.id,
      { appointmentDate: moved!.appointmentDate!, appointmentTime: '10:00' },
      { appointmentDate: new Date('2030-03-05T00:00:00Z'), appointmentTime: '11:00', note: 'x' }
    ).catch((e) => e);
    expect(isSlotIndexViolation(error)).toBe(true);

    const cancelled = await cancelPatientAppointment(a, row.id, 'Cancelled by patient');
    expect(cancelled).toMatchObject({ status: 'cancelled', notes: 'Staff note\nRescheduled by patient\nCancelled by patient' });
    expect(await cancelPatientAppointment(a, row.id, 'again')).toBeNull();
    const fresh = await appointment(a, me, { doctorId: doc, appointmentTime: '15:00', notes: '' });
    expect((await cancelPatientAppointment(a, fresh.id, 'Cancelled'))!.notes).toBe('Cancelled');
  });
});

describe('patient check-in and queue', () => {
  it('finds the arrivable in-person appointment, seats and checks in, and shows the entry', async () => {
    const a = await tenant();
    const me = await patient([a]);
    const doc = await doctor(a);
    const day = { start: new Date('2030-03-03T16:00:00Z'), end: new Date('2030-03-04T15:59:59Z') };
    await appointment(a, me, { doctorId: doc, modality: 'teleconsult', appointmentTime: '08:00' });
    await appointment(a, me, { doctorId: doc, status: 'cancelled', appointmentTime: '08:30' });
    const late = await appointment(a, me, { doctorId: doc, appointmentTime: '14:00' });
    const early = await appointment(a, me, { doctorId: doc, appointmentTime: '09:00' });
    expect(await arrivableAppointmentToday(a, [me], day)).toEqual({ _id: early.id, patient: me, doctor: doc });
    expect(late.id).not.toBe(early.id);
    expect(await arrivableAppointmentToday(a, [], day)).toBeNull();

    expect(await livePatientQueueRow({ patientIds: [me], tenantIds: [a] })).toBeNull();
    const [room] = await db().insert(rooms).values({ id: newId(), tenantId: a, name: 'Room 2' }).returning();
    const entry = await insertQueueEntry({ tenantId: a, queueNumber: 'A20300304-001', patient: { id: me, firstName: 'Ana', lastName: 'Reyes' }, queueType: 'appointment', appointmentId: early.id, doctorId: doc, roomId: room.id });
    expect(await livePatientQueueRow({ patientIds: [me], tenantIds: [a] })).toMatchObject({ id: entry.id, checkedIn: false });
    expect(await livePatientQueueRow({ patientIds: [me], tenantIds: [] })).toBeNull();

    await markQueueCheckedIn(entry.id);
    const [stored] = await db().select().from(queues).where(eq(queues.id, entry.id));
    expect(stored).toMatchObject({ checkedIn: true, checkInMethod: 'app', checkedInAt: expect.any(Date) });

    const view = await patientQueueDoc(stored, { sameClinic: true });
    expect(view).toMatchObject({ _id: entry.id, queueNumber: 'A20300304-001', doctor: { _id: doc, firstName: 'Jose', lastName: 'Cruz' }, room: { _id: room.id, name: 'Room 2' } });
    expect(view.doctor).not.toHaveProperty('email');
  });
});

describe('patient waitlist', () => {
  it('lists waiting and recently filled entries, leaves only a waiting one', async () => {
    const a = await tenant();
    const b = await tenant();
    const me = await patient([a]);
    const meAtB = await patient([b]);
    const doc = await doctor(a);
    const docB = await doctor(b);

    const waiting = await upsertWaitingEntry(a, me, { doctorId: doc, preferredDate: new Date('2030-03-04T00:00:00Z'), preferredTime: '09:00', priority: 0 });
    const filled = await upsertWaitingEntry(b, meAtB, { doctorId: docB, priority: 0 });
    await db().update(waitlistEntries).set({ status: 'filled', filledAt: new Date() }).where(eq(waitlistEntries.id, filled.id));
    const oldFill = await upsertWaitingEntry(b, meAtB, { priority: 0 });
    await db().update(waitlistEntries).set({ status: 'filled', filledAt: new Date('2020-01-01T00:00:00Z') }).where(eq(waitlistEntries.id, oldFill.id));

    const list = await patientWaitlist({ patientIds: [me, meAtB], tenantIds: [a, b] }, new Date(Date.now() - 30 * 86400000));
    expect(list.map((e) => e._id).sort()).toEqual([waiting.id, filled.id].sort());
    expect(list.find((e) => e._id === waiting.id)).toMatchObject({ tenantId: a, patient: me, preferredTime: '09:00', doctor: { _id: doc, firstName: 'Jose' } });
    expect(list[0]).not.toHaveProperty('priority');

    expect(await waitingEntriesOf([me, meAtB])).toEqual([
      { _id: waiting.id, tenantId: a, patient: me, doctor: doc, preferredDate: new Date('2030-03-04T00:00:00Z'), status: 'waiting' },
    ]);

    expect(await removeWaitlistEntry({ patientIds: [meAtB], tenantIds: null }, waiting.id)).toBeNull();
    expect(await removeWaitlistEntry({ patientIds: [me], tenantIds: [a] }, waiting.id)).toMatchObject({ _id: waiting.id, status: 'removed' });
    expect(await removeWaitlistEntry({ patientIds: [me], tenantIds: [a] }, waiting.id)).toBeNull();
  });
});

describe('patient document requests', () => {
  it('creates with a per-kind clinic code, one pending per kind, lists and cancels', async () => {
    const a = await tenant();
    const me = await patient([a]);
    const other = await patient([a]);
    const [visit] = await db().insert(visits).values({ id: newId(), tenantId: a, patientId: me, visitCode: 'V-000201', status: 'closed' }).returning();
    const [draft] = await db().insert(visits).values({ id: newId(), tenantId: a, patientId: me, visitCode: 'V-000202', status: 'draft' }).returning();
    // A request already numbered MCR-000004 (migrated): the counter starts after it.
    await db().insert(documentRequests).values({ tenantId: a, patientId: other, kind: 'medical_certificate', requestCode: 'MCR-000004', purpose: 'school', status: 'released' });

    expect(await certifiableVisit(visit.id, [me], [a])).toMatchObject({ _id: visit.id, tenantId: a, patient: me, visitCode: 'V-000201' });
    expect(await certifiableVisit(draft.id, [me], [a])).toBeNull();
    expect(await certifiableVisit(visit.id, [other], [a])).toBeNull();
    expect(await certifiableVisit(visit.id, [me], [])).toBeNull();

    const cert = await createPatientDocumentRequest(a, me, { kind: 'medical_certificate', prefix: 'MCR', purpose: 'sick_leave', visitId: visit.id });
    expect(cert).toMatchObject({ tenantId: a, patient: me, requestCode: 'MCR-000005', visit: visit.id, status: 'pending' });
    expect(cert).not.toHaveProperty('periodFrom');
    expect(await pendingDocumentRequestExists(a, me, 'medical_certificate')).toBe(true);
    await expect(createPatientDocumentRequest(a, me, { kind: 'medical_certificate', prefix: 'MCR', purpose: 'school', visitId: visit.id })).rejects.toBeInstanceOf(
      DocumentRequestPendingError
    );

    const records = await createPatientDocumentRequest(a, me, { kind: 'medical_records', prefix: 'MRR', purpose: 'personal', periodFrom: '2026-01-01' });
    expect(records).toMatchObject({ requestCode: 'MRR-000001', periodFrom: '2026-01-01' });

    const listed = await patientDocumentRequests({ patientIds: [me], tenantIds: [a] }, undefined);
    expect(listed.map((r) => r._id).sort()).toEqual([cert._id, records._id].sort());
    expect(listed.find((r) => r._id === cert._id)!.visit).toEqual({ _id: visit.id, visitCode: 'V-000201', date: expect.any(Date) });
    expect(await patientDocumentRequests({ patientIds: [me], tenantIds: [a] }, 'medical_records')).toHaveLength(1);

    expect(await ownedDocumentRequestDoc({ patientIds: [other], tenantIds: null }, cert._id)).toBeNull();
    expect(await ownedDocumentRequestDoc({ patientIds: [me], tenantIds: [a] }, cert._id)).toMatchObject({ visit: visit.id });

    const cancelled = await cancelDocumentRequest(cert._id);
    expect(cancelled).toMatchObject({ status: 'cancelled', decidedAt: expect.any(Date), visit: { _id: visit.id } });
    expect(await cancelDocumentRequest(cert._id)).toBeNull();
  });
});

describe('patient notification feed', () => {
  it('reads the recent records in scope and keeps the read list', async () => {
    const a = await tenant();
    const b = await tenant();
    const me = await patient([a, b]);
    const since = new Date(Date.now() - 90 * 86400000);

    await appointment(a, me, { status: 'confirmed', reason: 'Check-up' });
    await appointment(a, me, { status: 'completed', appointmentTime: '10:00' });
    await appointment(b, me, { status: 'pending' });
    await db().insert(labResults).values([
      { tenantId: a, patientId: me, status: 'completed', requestTestType: 'CBC', abnormalFlags: { hb: 'low' } },
      { tenantId: a, patientId: me, status: 'completed', requestTestType: 'Lipids', awaitingReview: true },
      { tenantId: a, patientId: me, status: 'in-progress', requestTestType: 'FBS' },
    ]);
    const [inv] = await db().insert(invoices).values({ tenantId: a, patientId: me, invoiceNumber: 'INV-1', total: 500, status: 'partial' }).returning();
    await db().insert(invoicePayments).values({ invoiceId: inv.id, position: 0, method: 'cash', amount: 200 });
    await db().insert(invoices).values({ tenantId: a, patientId: me, invoiceNumber: 'INV-2', total: 100, status: 'paid' });
    await db().insert(prescriptions).values({ tenantId: a, patientId: me, status: 'active' });
    await db().insert(patientMessages).values({ tenantId: a, patientId: me, title: 'Hi', message: 'Fasting', sender: { kind: 'staff', name: 'Dr. Reyes' } });

    const feed = await notificationFeedRecords({ patientIds: [me], tenantIds: [a] }, since);
    expect(feed.appointments.map((x) => x.status)).toEqual(['confirmed']);
    expect(feed.appointments[0]).toMatchObject({ reason: 'Check-up', appointmentTime: '09:00' });
    expect(feed.labResults).toEqual([expect.objectContaining({ request: { testType: 'CBC' }, status: 'completed', abnormalFlags: { hb: 'low' } })]);
    expect(feed.invoices).toEqual([expect.objectContaining({ invoiceNumber: 'INV-1', total: 500, status: 'partial', payments: [{ amount: 200 }] })]);
    expect(feed.prescriptions).toHaveLength(1);
    expect(feed.messages).toEqual([expect.objectContaining({ title: 'Hi', sender: { kind: 'staff', name: 'Dr. Reyes' } })]);

    const both = await notificationFeedRecords({ patientIds: [me], tenantIds: null }, since);
    expect(both.appointments.map((x) => x.status).sort()).toEqual(['confirmed', 'pending']);

    expect(await readNotificationIdsOf(me)).toEqual([]);
    await addReadNotificationIds(me, ['a', 'b'], 500);
    await addReadNotificationIds(me, ['b', 'c', 'd'], 3);
    expect(await readNotificationIdsOf(me)).toEqual(['b', 'c', 'd']);
    await setReadNotificationIds(me, ['x']);
    expect(await readNotificationIdsOf(me)).toEqual(['x']);
  });
});
