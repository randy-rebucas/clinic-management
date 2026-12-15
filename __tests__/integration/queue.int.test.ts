import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));
vi.mock('@/lib/api/tenant-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(),
}));
vi.mock('@/app/lib/auth-helpers', async (orig) => ({ ...(await orig<typeof import('@/app/lib/auth-helpers')>()), requirePermission: vi.fn(async () => null) }));
vi.mock('@/lib/audit', () => ({ createAuditLog: vi.fn() }));

import { NextRequest } from 'next/server';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { appointments, doctors, patients, patientTenants, queues, rooms, tenants, visits } from '@/lib/db/schema';
import {
  ConsultTakenError,
  QueueChangedError,
  appointmentServedInQueue,
  attendedInQueue,
  callInWaiting,
  claimPositionNotice,
  closeLiveEntryForAppointment,
  closeQueueDay,
  consultAverages,
  countWaitingAhead,
  entriesInConsult,
  entryForVisit,
  firstCheckedInWaiting,
  getQueueEntry,
  getQueueRow,
  insertQueueEntry,
  listQueue,
  liveEntryOfPatient,
  liveRoomEntries,
  mergeQueueVitals,
  newestEntryOfPatient,
  nextQueueNumber,
  populateQueue,
  queueCountsByRoom,
  saveWaitEstimates,
  seatPatientOnce,
  updateQueueEntry,
} from '@/lib/data/queue';
import {
  RoomNameTakenError,
  createRoom,
  deleteRoom,
  getRoom,
  listRooms,
  roomExists,
  roomHasQueueHistory,
  updateRoom,
} from '@/lib/data/rooms';
import { closeOpenAppointment, openAppointmentsInRange, roomBookingCounts, setAppointmentStatusIf } from '@/lib/data/appointments';
import { hadVisitBetween, openVisitSince, visitExists } from '@/lib/data/visits';
import { requireTenantSession } from '@/lib/api/tenant-session';
import { POST as addToQueue } from '@/app/api/queue/route';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], firstName = 'Ana') {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName,
    lastName: 'Reyes',
    patientCode: `P-${id.slice(-4)}`,
    dateOfBirth: new Date('1990-05-01T00:00:00Z'),
    sex: 'female',
    phone: '09171234567',
  });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function doctor(tenantId: string, lastName = 'Cruz') {
  const id = newId();
  await db().insert(doctors).values({ id, tenantId, firstName: 'Jo', lastName, email: `${id}@x.dev` });
  return id;
}

async function seat(
  tenantId: string,
  patientId: string,
  extra: Partial<typeof queues.$inferInsert> = {}
): Promise<typeof queues.$inferSelect> {
  const [row] = await db()
    .insert(queues)
    .values({ id: newId(), tenantId, patientId, patientName: 'Ana Reyes', queueType: 'walk-in', queueNumber: `W-${newId().slice(-6)}`, ...extra })
    .returning();
  return row;
}

const at = (iso: string) => new Date(iso);

beforeEach(resetDb);
afterAll(closeDb);

describe('seating a patient', () => {
  it('numbers entries per type and clinic-local day, carrying on from numbers already given', async () => {
    const t = await tenant('q-num');
    const p = await patient([t]);
    // A number given before the switch to counters, on the clinic-local day 2030-03-05 (Manila).
    await seat(t, p, { queueNumber: 'W20300305-007', status: 'completed' });

    const when = at('2030-03-04T17:00:00Z'); // 01:00 on the 5th in Manila
    expect(await nextQueueNumber(t, 'walk-in', 'Asia/Manila', when)).toBe('W20300305-008');
    expect(await nextQueueNumber(t, 'walk-in', 'Asia/Manila', when)).toBe('W20300305-009');
    expect(await nextQueueNumber(t, 'appointment', 'Asia/Manila', when)).toBe('A20300305-001');
    expect(await nextQueueNumber(t, 'follow-up', 'Asia/Manila', when)).toBe('F20300305-001');
    expect(await nextQueueNumber(await tenant('q-num2'), 'walk-in', 'Asia/Manila', when)).toBe('W20300305-001');
  });

  it('stores the entry with a check-in QR that names it, and reads it back populated for this clinic', async () => {
    const t = await tenant('q-seat');
    const other = await tenant('q-other');
    const p = await patient([t]);
    const d = await doctor(t);
    const foreignDoctor = await doctor(other);
    const [room] = await db().insert(rooms).values({ tenantId: t, name: 'Room 1', roomNumber: '101' }).returning();

    const row = await insertQueueEntry({
      tenantId: t,
      queueNumber: 'W20300305-001',
      patient: { id: p.toUpperCase(), firstName: 'Ana', lastName: 'Reyes' },
      queueType: 'walk-in',
      doctorId: d,
      roomId: room.id,
      priority: 2,
      notes: 'fever',
      checkIn: { method: 'app' },
    });
    expect(row).toMatchObject({ patientId: p, patientName: 'Ana Reyes', status: 'waiting', priority: 2, checkedIn: true, checkInMethod: 'app' });
    expect(row.checkedInAt).toBeInstanceOf(Date);
    expect(JSON.parse(row.qrCode!)).toMatchObject({ queueId: row.id, patientId: p, appointmentId: null });

    const doc = await getQueueEntry(t, row.id);
    expect(doc).toMatchObject({
      _id: row.id,
      patient: { _id: p, firstName: 'Ana', lastName: 'Reyes', patientCode: expect.any(String) },
      doctor: { _id: d, firstName: 'Jo', lastName: 'Cruz' },
      room: { _id: room.id, name: 'Room 1', roomNumber: '101' },
    });
    expect(doc).not.toHaveProperty('appointment');
    expect(doc).not.toHaveProperty('completedAt');

    // Another clinic's doctor, or a patient no longer at the clinic, populate as null.
    const stray = await seat(t, await patient([other]), { doctorId: foreignDoctor });
    const [strayDoc] = await populateQueue(t, [stray]);
    expect(strayDoc.patient).toBeNull();
    expect(strayDoc.doctor).toBeNull();
    expect(await getQueueEntry(other, row.id)).toBeNull();
  });

  it('populates the appointment when asked', async () => {
    const t = await tenant('q-apt');
    const p = await patient([t]);
    const d = await doctor(t);
    const [apt] = await db()
      .insert(appointments)
      .values({ tenantId: t, patientId: p, doctorId: d, appointmentCode: 'APT-000009', appointmentDate: at('2030-03-05T00:00:00Z'), appointmentTime: '09:00' })
      .returning();
    const row = await seat(t, p, { appointmentId: apt.id });

    expect((await getQueueEntry(t, row.id, { appointment: true }))?.appointment).toEqual({
      _id: apt.id,
      appointmentCode: 'APT-000009',
      appointmentDate: apt.appointmentDate,
      appointmentTime: '09:00',
    });
  });

  it("finds a patient's live entry and nobody else's", async () => {
    const t = await tenant('q-live');
    const p = await patient([t]);
    await seat(t, p, { status: 'completed' });
    expect(await liveEntryOfPatient(t, p)).toBeNull();
    const live = await seat(t, p, { status: 'away' });
    expect(await liveEntryOfPatient(t, p)).toMatchObject({ id: live.id });
    expect(await liveEntryOfPatient(await tenant('q-live2'), p)).toBeNull();
  });
});

describe('seating a patient', () => {
  it('seats a patient once when several desks add them at the same moment', async () => {
    const t = await tenant('q-once');
    const p = await patient([t]);
    vi.mocked(requireTenantSession).mockResolvedValue({ tenantId: t, session: { userId: newId(), email: 'd@x.dev', role: 'admin', tenantId: t } } as any);
    const add = () => addToQueue(new NextRequest('http://x/api/queue', { method: 'POST', body: JSON.stringify({ patientId: p, queueType: 'walk-in' }) }));
    const res = await Promise.all([add(), add(), add(), add(), add()]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect((await res.find((r) => r.status === 409)!.json()).error).toMatch(/already in the queue as \S+/);
    expect(await db().select().from(queues)).toHaveLength(1);
  });

  it('returns the live entry, seats again once it closed, and numbers different patients apart', async () => {
    const t = await tenant('q-again');
    const ids = await Promise.all(['Ana', 'Ben', 'Cy'].map((n) => patient([t], n)));
    const seatNow = (id: string) => seatPatientOnce({ tenantId: t, patient: { id, firstName: 'A', lastName: 'B' }, queueType: 'walk-in' }, 'Asia/Manila');
    const first = await Promise.all(ids.map(seatNow));
    expect(new Set(first.map((r) => r.seated && r.row.queueNumber)).size).toBe(3);

    const again = await seatNow(ids[0]);
    if (!first[0].seated) throw new Error('not seated');
    expect(again).toMatchObject({ seated: false, live: { id: first[0].row.id } });
    await updateQueueEntry(first[0].row, { status: 'completed' });
    expect((await seatNow(ids[0])).seated).toBe(true);
  });
});

describe('the line', () => {
  it('lists in call order: priority first, then who joined first', async () => {
    const t = await tenant('q-order');
    const p = await patient([t]);
    const late = await seat(t, p, { queuedAt: at('2030-03-05T02:00:00Z') });
    const early = await seat(t, p, { queuedAt: at('2030-03-05T01:00:00Z') });
    const urgent = await seat(t, p, { queuedAt: at('2030-03-05T03:00:00Z'), priority: 2 });

    expect((await listQueue(t, { statuses: ['waiting'], limit: 10 })).map((r) => r.id)).toEqual([urgent.id, early.id, late.id]);
    expect((await listQueue(t, { statuses: ['waiting'], order: 'joined', limit: 10 })).map((r) => r.id)).toEqual([early.id, late.id, urgent.id]);
    expect(await listQueue(t, { statuses: [], limit: 10 })).toEqual([]);
  });

  it("'all' is everyone still live plus today's finished entries", async () => {
    const t = await tenant('q-all');
    const p = await patient([t]);
    const today = at('2030-03-05T00:00:00Z');
    const oldLive = await seat(t, p, { status: 'away', queuedAt: at('2030-03-04T01:00:00Z') });
    await seat(t, p, { status: 'completed', queuedAt: at('2030-03-04T02:00:00Z') });
    const doneToday = await seat(t, p, { status: 'completed', queuedAt: at('2030-03-05T02:00:00Z') });

    expect((await listQueue(t, { liveOrSince: today, limit: 10 })).map((r) => r.id).sort()).toEqual([oldLive.id, doneToday.id].sort());
  });

  it('filters by doctor, room, check-in and away reason (no reason means the lab)', async () => {
    const t = await tenant('q-filter');
    const p = await patient([t]);
    const d = await doctor(t);
    const lab = await seat(t, p, { status: 'away', doctorId: d });
    const labNamed = await seat(t, p, { status: 'away', awayReason: 'lab' });
    await seat(t, p, { status: 'away', awayReason: 'missed' });

    const atLab = await listQueue(t, { statuses: ['away'], awayReasonNot: 'missed', limit: 10 });
    expect(atLab.map((r) => r.id).sort()).toEqual([lab.id, labNamed.id].sort());
    expect((await listQueue(t, { statuses: ['away'], doctorId: d.toUpperCase(), limit: 10 })).map((r) => r.id)).toEqual([lab.id]);
    expect(await listQueue(t, { statuses: ['away'], checkedIn: true, limit: 10 })).toEqual([]);
  });

  it("counts who is ahead in the patient's own line", async () => {
    const t = await tenant('q-ahead');
    const p = await patient([t]);
    const d = await doctor(t);
    await seat(t, p, { doctorId: d, queuedAt: at('2030-03-05T01:00:00Z') });
    await seat(t, p, { doctorId: d, queuedAt: at('2030-03-05T03:00:00Z'), priority: 1 });
    await seat(t, p, { queuedAt: at('2030-03-05T00:00:00Z') }); // the unassigned line
    await seat(t, p, { doctorId: d, queuedAt: at('2030-03-05T00:30:00Z'), status: 'in-progress' });

    expect(await countWaitingAhead(t, { doctor: d, priority: 0, queuedAt: at('2030-03-05T02:00:00Z') })).toBe(2);
    expect(await countWaitingAhead(t, { doctor: d, priority: 1, queuedAt: at('2030-03-05T02:00:00Z') })).toBe(0);
    expect(await countWaitingAhead(t, { doctor: null, priority: 0, queuedAt: at('2030-03-05T02:00:00Z') })).toBe(1);
  });

  it("averages each doctor's consults today, starting from recent entries", async () => {
    const t = await tenant('q-avg');
    const p = await patient([t]);
    const d = await doctor(t);
    const todayStart = at('2030-03-05T00:00:00Z');
    const consult = (start: string, minutes: number, queuedAt = '2030-03-05T00:30:00Z', doctorId: string | null = d) =>
      seat(t, p, { status: 'completed', doctorId, queuedAt: at(queuedAt), startedAt: at(start), completedAt: new Date(at(start).getTime() + minutes * 60_000) });
    await consult('2030-03-05T01:00:00Z', 10);
    await consult('2030-03-05T02:00:00Z', 20, '2030-03-04T12:00:00Z'); // joined last night, seen today
    await consult('2030-03-04T05:00:00Z', 90, '2030-03-04T04:00:00Z'); // yesterday
    await consult('2030-03-05T03:00:00Z', 30, '2030-03-05T00:30:00Z', null);

    const averages = await consultAverages(t, todayStart);
    expect(averages.find((a) => a.doctor === d)).toEqual({ doctor: d, avg: 15, n: 2 });
    expect(averages.find((a) => a.doctor === 'none')).toEqual({ doctor: 'none', avg: 30, n: 1 });
  });

  it('saves wait estimates only on entries still in the state they were read in', async () => {
    const t = await tenant('q-wait');
    const p = await patient([t]);
    const waiting = await seat(t, p);
    const away = await seat(t, p, { status: 'away', estimatedWaitTime: 25 });
    const moved = await seat(t, p, { status: 'in-progress' });

    await saveWaitEstimates(t, [
      { id: waiting.id, minutes: 15 },
      { id: away.id, minutes: null },
      { id: moved.id, minutes: 40 },
    ]);

    expect((await getQueueRow(t, waiting.id))?.estimatedWaitTime).toBe(15);
    expect((await getQueueRow(t, away.id))?.estimatedWaitTime).toBeNull();
    expect((await getQueueRow(t, moved.id))?.estimatedWaitTime).toBeNull();
  });

  it('claims each "you\'re Nth" push once, and again only when they move up', async () => {
    const t = await tenant('q-claim');
    const row = await seat(t, await patient([t]));

    expect(await claimPositionNotice(row.id, 3)).toBe(true);
    expect(await claimPositionNotice(row.id, 3)).toBe(false);
    expect(await claimPositionNotice(row.id, 4)).toBe(false);
    expect(await claimPositionNotice(row.id, 2)).toBe(true);
  });
});

describe('changing an entry', () => {
  it('saves only while the status is the one read, and works out the consult length on completion', async () => {
    const t = await tenant('q-upd');
    const row = await seat(t, await patient([t]), { status: 'in-progress', startedAt: at('2030-03-05T01:00:00Z') });

    const done = await updateQueueEntry(row, { status: 'completed', completedAt: at('2030-03-05T01:25:00Z') }, { guardStatus: true });
    expect(done).toMatchObject({ status: 'completed', consultationDuration: 25 });

    // A second desk still holding the in-progress row loses.
    await expect(updateQueueEntry(row, { status: 'cancelled' }, { guardStatus: true })).rejects.toBeInstanceOf(QueueChangedError);
    // Other edits don't need the status to hold.
    expect((await updateQueueEntry(row, { notes: 'left a note' }))?.notes).toBe('left a note');
  });

  it('lets one patient at a time into consult with a doctor', async () => {
    const t = await tenant('q-one');
    const p = await patient([t]);
    const d = await doctor(t);
    await seat(t, p, { status: 'in-progress', doctorId: d });
    const next = await seat(t, p, { doctorId: d });

    await expect(updateQueueEntry(next, { status: 'in-progress' }, { guardStatus: true })).rejects.toBeInstanceOf(ConsultTakenError);
    await expect(callInWaiting(t, next.id, d)).rejects.toBeInstanceOf(ConsultTakenError);
    expect((await entriesInConsult(t)).map((e) => e.doctor)).toEqual([d]);
  });

  it('calls in only a patient still waiting, starting the clocks and taking the doctor', async () => {
    const t = await tenant('q-call');
    const p = await patient([t]);
    const d = await doctor(t);
    const notHere = await seat(t, p, { checkedIn: false });
    const first = await seat(t, p, { checkedIn: true, queuedAt: at('2030-03-05T02:00:00Z') });

    expect(await firstCheckedInWaiting(t, null)).toBe(first.id);
    expect(await firstCheckedInWaiting(t, d)).toBeNull();
    const called = await callInWaiting(t, first.id, d);
    expect(called).toMatchObject({ status: 'in-progress', doctorId: d });
    expect(called?.startedAt).toBeInstanceOf(Date);
    expect(called?.calledAt).toBeInstanceOf(Date);
    expect(await callInWaiting(t, first.id, d)).toBeNull();
    expect((await getQueueRow(t, notHere.id))?.status).toBe('waiting');
  });

  it('merges vitals into the ones already taken', async () => {
    const t = await tenant('q-vitals');
    const row = await seat(t, await patient([t]), { vitals: { bp: '120/80', hr: 70 } });

    const saved = await mergeQueueVitals(t, row.id, { hr: 88, tempC: 37.2 });
    expect(saved?.vitals).toEqual({ bp: '120/80', hr: 88, tempC: 37.2 });
    expect(await mergeQueueVitals(await tenant('q-vitals2'), row.id, { hr: 1 })).toBeNull();
  });

  it("finds the patient's newest entry, and the one for a visit being written", async () => {
    const t = await tenant('q-visit');
    const p = await patient([t]);
    const visitId = newId();
    await db().insert(visits).values({ id: visitId, tenantId: t, patientId: p, visitCode: 'V-1', date: at('2030-03-05T03:00:00Z') });
    await seat(t, p, { status: 'waiting', queuedAt: at('2030-03-05T01:00:00Z') });
    const newer = await seat(t, p, { status: 'in-progress', queuedAt: at('2030-03-05T02:00:00Z') });

    expect((await newestEntryOfPatient(t, p, ['waiting', 'in-progress']))?.id).toBe(newer.id);
    expect(await entryForVisit(t, { patientId: p, visitId, from: at('2030-03-04T11:00:00Z'), to: at('2030-03-05T04:00:00Z') })).toMatchObject({
      _id: newer.id,
      status: 'in-progress',
    });
    expect(await entryForVisit(t, { patientId: p, visitId, from: at('2030-03-05T02:30:00Z'), to: at('2030-03-05T04:00:00Z') })).toBeNull();
    await db().update(queues).set({ visitId }).where(eq(queues.id, newer.id));
    expect(await entryForVisit(t, { patientId: p, visitId, from: at('2030-03-05T02:30:00Z'), to: at('2030-03-05T04:00:00Z') })).toMatchObject({ _id: newer.id });
  });
});

describe('closing entries', () => {
  it('closes the day: in consult and at the lab completed, not here a no-show, the rest of the line cancelled', async () => {
    const t = await tenant('q-eod');
    const p = await patient([t]);
    const q = (status: 'waiting' | 'in-progress' | 'away', awayReason?: 'lab' | 'missed') =>
      seat(t, p, { status, awayReason: awayReason ?? null, queuedAt: at('2030-03-05T02:00:00Z') });
    const inConsult = await q('in-progress');
    const atLab = await q('away');
    const missed = await q('away', 'missed');
    const waiting = await q('waiting');
    const tomorrow = await seat(t, p, { queuedAt: at('2030-03-06T02:00:00Z') });

    const now = at('2030-03-05T12:00:00Z');
    expect(await closeQueueDay(t, { start: at('2030-03-05T00:00:00Z'), end: now }, 'cancelled', now)).toEqual([2, 1, 1]);

    const status = async (id: string) => (await getQueueRow(t, id))!;
    expect(await status(inConsult.id)).toMatchObject({ status: 'completed', completedAt: now, completionNotes: 'Auto-closed by end-of-day cleanup' });
    expect((await status(atLab.id)).status).toBe('completed');
    expect((await status(missed.id)).status).toBe('no-show');
    expect((await status(waiting.id)).status).toBe('cancelled');
    expect((await status(tomorrow.id)).status).toBe('waiting');
  });

  it("closes the patient's live entry when their appointment closes", async () => {
    const t = await tenant('q-apt-close');
    const p = await patient([t]);
    const d = await doctor(t);
    const [apt] = await db().insert(appointments).values({ tenantId: t, patientId: p, doctorId: d, appointmentDate: at('2030-03-05T00:00:00Z'), appointmentTime: '09:00' }).returning();
    const linked = await seat(t, p, { appointmentId: apt.id, status: 'in-progress', queuedAt: at('2030-03-05T00:30:00Z'), startedAt: at('2030-03-05T01:00:00Z') });

    expect(await closeLiveEntryForAppointment(t, { patientId: p, appointmentId: apt.id, status: 'completed' })).toBe(true);
    const row = await getQueueRow(t, linked.id);
    expect(row?.status).toBe('completed');
    expect(row?.completedAt).toBeInstanceOf(Date);
    expect(row?.consultationDuration).toEqual(expect.any(Number));
    expect(await closeLiveEntryForAppointment(t, { patientId: p, appointmentId: apt.id, status: 'cancelled' })).toBe(false);

    expect(await appointmentServedInQueue(t, apt.id)).toBe(true);
    expect(await attendedInQueue(t, { appointmentId: newId(), patientId: p, start: at('2030-03-05T00:00:00Z'), end: at('2030-03-05T23:59:59Z') })).toBe(true);
    expect(await attendedInQueue(t, { appointmentId: newId(), patientId: p, start: at('2030-03-06T00:00:00Z'), end: at('2030-03-06T23:59:59Z') })).toBe(false);
  });
});

describe('rooms', () => {
  it('adds, lists, changes and removes rooms, one name per clinic', async () => {
    const t = await tenant('r-crud');
    const a = await createRoom(t, { name: 'Room A', roomType: 'consultation', equipment: ['ECG'] });
    await createRoom(t, { name: 'Room B', roomType: 'procedure', status: 'maintenance' });
    await createRoom(await tenant('r-other'), { name: 'Room A' });
    await expect(createRoom(t, { name: 'Room A' })).rejects.toBeInstanceOf(RoomNameTakenError);

    expect((await listRooms(t)).map((r) => r.name)).toEqual(['Room A', 'Room B']);
    expect((await listRooms(t, { roomType: 'procedure' })).map((r) => r.name)).toEqual(['Room B']);
    expect((await listRooms(t, { statuses: ['available', 'occupied'] })).map((r) => r.name)).toEqual(['Room A']);

    const saved = await updateRoom(t, a.id, { floor: 2, notes: 'by the stairs' });
    expect(saved?.before.floor).toBeNull();
    expect(saved?.after).toMatchObject({ floor: 2, notes: 'by the stairs', equipment: ['ECG'] });
    expect((await updateRoom(t, a.id, { notes: null }))?.after.notes).toBeNull();
    await expect(updateRoom(t, a.id, { name: 'Room B' })).rejects.toBeInstanceOf(RoomNameTakenError);
    expect(await updateRoom(await tenant('r-x'), a.id, { floor: 1 })).toBeNull();

    expect(await roomExists(t, a.id)).toBe(true);
    expect(await roomHasQueueHistory(t, a.id)).toBe(false);
    expect(await deleteRoom(t, a.id)).toBe(true);
    expect(await getRoom(t, a.id)).toBeNull();
  });

  it("counts who is in each room, the room's consults, and bookings that name it", async () => {
    const t = await tenant('r-page');
    const p = await patient([t]);
    const d = await doctor(t, 'Santos');
    const room = await createRoom(t, { name: 'Room 1' });
    await seat(t, p, { roomId: room.id, status: 'in-progress', doctorId: d, startedAt: at('2030-03-05T01:00:00Z') });
    await seat(t, p, { roomId: room.id, status: 'waiting' });
    await seat(t, p, { roomId: room.id, status: 'completed', completedAt: at('2030-03-05T01:00:00Z') });
    await seat(t, p, { roomId: room.id, status: 'completed', completedAt: at('2030-01-01T01:00:00Z') });

    const live = await liveRoomEntries(t);
    expect(live).toHaveLength(2);
    expect(live.find((e) => e.status === 'in-progress')?.doctor).toEqual({ firstName: 'Jo', lastName: 'Santos' });
    expect(await queueCountsByRoom(t, at('2030-03-01T00:00:00Z'))).toEqual([{ room: room.id, n: 1 }]);
    expect(await queueCountsByRoom(t)).toEqual([{ room: room.id, n: 4 }]);
    expect(await roomHasQueueHistory(t, room.id)).toBe(true);

    const book = (date: string, time: string, roomText: string, status: 'scheduled' | 'cancelled' = 'scheduled') =>
      db().insert(appointments).values({ tenantId: t, patientId: p, doctorId: d, appointmentDate: at(date), appointmentTime: time, room: roomText, status });
    await book('2030-03-01T00:00:00Z', '09:00', ' Room 1 ');
    await book('2030-03-05T02:00:00Z', '09:00', 'room 1');
    await book('2030-03-09T00:00:00Z', '09:00', 'ROOM 1');
    await book('2030-03-09T00:00:00Z', '10:00', 'Room 1', 'cancelled');
    await book('2030-03-09T00:00:00Z', '11:00', '');

    const counts = await roomBookingCounts(t, at('2030-02-01T00:00:00Z'), { start: at('2030-03-05T00:00:00Z'), end: at('2030-03-05T23:59:59Z') });
    expect(counts).toEqual([{ key: 'room 1', label: 'Room 1', past: 1, today: 1, ahead: 1 }]);
  });
});

describe('appointments closed from the queue and by the clock', () => {
  it("closes the patient's open appointment for the day, or the linked one", async () => {
    const t = await tenant('a-close');
    const p = await patient([t]);
    const d = await doctor(t);
    const day = { start: at('2030-03-05T00:00:00Z'), end: at('2030-03-05T23:59:59Z') };
    const [today] = await db().insert(appointments).values({ tenantId: t, patientId: p, doctorId: d, appointmentDate: at('2030-03-05T00:00:00Z'), appointmentTime: '09:00', status: 'confirmed' }).returning();
    const [future] = await db().insert(appointments).values({ tenantId: t, patientId: p, doctorId: d, appointmentDate: at('2030-03-09T00:00:00Z'), appointmentTime: '09:00' }).returning();

    expect(await closeOpenAppointment(t, { patientId: p, day, status: 'completed' })).toEqual({ id: today.id, previous: 'confirmed' });
    expect(await closeOpenAppointment(t, { patientId: p, day, status: 'completed' })).toBeNull();
    expect(await closeOpenAppointment(t, { patientId: p, appointmentId: future.id, status: 'cancelled' })).toEqual({ id: future.id, previous: 'scheduled' });
    expect(await closeOpenAppointment(t, { patientId: p, status: 'cancelled' })).toBeNull();
  });

  it('finds open appointments in a window and changes their status only from the given ones', async () => {
    const t = await tenant('a-window');
    const p = await patient([t]);
    const d = await doctor(t);
    const [timed] = await db().insert(appointments).values({ tenantId: t, patientId: p, doctorId: d, appointmentDate: at('2030-03-05T00:00:00Z'), appointmentTime: '09:00' }).returning();
    await db().insert(appointments).values({ tenantId: t, patientId: p, doctorId: d, appointmentDate: at('2030-03-05T00:00:00Z'), appointmentTime: '10:00', status: 'cancelled' });
    const [scheduled] = await db().insert(appointments).values({ tenantId: t, patientId: p, providerId: null, doctorId: d, scheduledAt: at('2030-03-05T03:00:00Z') }).returning();

    const range = { start: at('2030-03-05T00:00:00Z'), end: at('2030-03-05T12:00:00Z') };
    expect((await openAppointmentsInRange(t, range)).map((a) => a.id).sort()).toEqual([timed.id, scheduled.id].sort());
    expect(await openAppointmentsInRange(t, { ...range, end: at('2030-03-05T00:00:00Z'), endExclusive: true })).toEqual([]);

    expect(await setAppointmentStatusIf(t, timed.id, ['scheduled', 'confirmed'], 'no-show')).toBe('scheduled');
    expect(await setAppointmentStatusIf(t, timed.id, ['scheduled', 'confirmed'], 'no-show')).toBeNull();
  });
});

describe('visits read by the queue', () => {
  it("finds the patient's open visit since they joined, and any visit on a day", async () => {
    const t = await tenant('v-queue');
    const p = await patient([t]);
    const older = newId();
    const open = newId();
    await db().insert(visits).values([
      { id: older, tenantId: t, patientId: p, visitCode: 'V-1', date: at('2030-03-04T01:00:00Z'), status: 'open' },
      { id: open, tenantId: t, patientId: p, visitCode: 'V-2', date: at('2030-03-05T02:00:00Z'), status: 'open' },
      { id: newId(), tenantId: t, patientId: p, visitCode: 'V-3', date: at('2030-03-05T03:00:00Z'), status: 'closed' },
    ]);

    expect(await openVisitSince(t, p, at('2030-03-05T00:00:00Z'))).toBe(open);
    expect(await openVisitSince(t, p, at('2030-03-05T04:00:00Z'))).toBeNull();
    expect(await hadVisitBetween(t, p, at('2030-03-05T00:00:00Z'), at('2030-03-05T23:59:59Z'))).toBe(true);
    expect(await hadVisitBetween(t, p, at('2030-03-06T00:00:00Z'), at('2030-03-06T23:59:59Z'))).toBe(false);
    expect(await visitExists(t, open)).toBe(true);
    expect(await visitExists(await tenant('v-other'), open)).toBe(false);
  });
});
