import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { patients, patientTenants, prescriptions, queues, roles, tenants, users, visits } from '@/lib/db/schema';
import {
  VisitInputError,
  addVisitAttachment,
  countPatientVisits,
  countVisitsCreated,
  createVisit,
  deleteVisit,
  exportPatientVisits,
  followUpsDue,
  getVisit,
  getVisitAttachment,
  listVisits,
  nextVisitCode,
  patientVisits,
  updateVisit,
  visitAttachmentBytes,
  visitInsights,
  visitOrderLinks,
} from '@/lib/data/visits';
import { patientAppointmentsSummary } from '@/lib/data/appointments';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], firstName = 'Ana', lastName = 'Reyes') {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName,
    lastName,
    patientCode: `P-${id.slice(-4)}`,
    dateOfBirth: new Date('1990-05-01T00:00:00Z'),
    sex: 'female',
    phone: '09171234567',
  });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

const roleOf = new Map<string, string>();

async function staff(tenantId: string, name = 'Dr. Lim') {
  let roleId = roleOf.get(tenantId);
  if (!roleId) {
    roleId = newId();
    await db().insert(roles).values({ id: roleId, name: 'doctor', displayName: 'Doctor', tenantId });
    roleOf.set(tenantId, roleId);
  }
  const id = newId();
  await db().insert(users).values({ id, name, email: `${id}@x.dev`, password: 'x', tenantId, roleId });
  return id;
}

const sig = (providerId: string) => ({ providerName: 'Dr. Lim', signatureData: 'data:image/png;base64,AAAA', providerId, signedAt: new Date('2026-12-01T03:00:00Z'), ipAddress: '1.2.3.4' });

beforeEach(resetDb);
afterAll(closeDb);

describe('creating and reading a visit', () => {
  it('stores the note with its lists and returns the Mongo shape', async () => {
    const t = await tenant('a');
    const doc = await staff(t);
    const p = await patient([t]);

    const row = await createVisit(t, {
      patient: p,
      provider: doc,
      contentAuthor: doc,
      date: '2026-12-01T02:00:00Z',
      chiefComplaint: 'Cough',
      vitals: { bp: '120/80', hr: '88', tempC: 37.2, spo2: '', rr: null },
      physicalExam: { lungs: 'clear', bogus: 'dropped' },
      soapNotes: { subjective: 'cough x3d' },
      diagnoses: [{ code: 'J06.9', description: 'URTI', primary: true }, { description: 'Fever' }],
      treatmentPlan: {
        medications: [{ name: 'Paracetamol', dosage: '500mg', quantity: 10 }],
        procedures: [{ name: 'Nebulization', scheduledDate: '2026-12-02' }],
        followUp: { date: '2026-12-08', instructions: 'Return if worse' },
      },
      digitalSignature: sig(doc),
      followUpDate: '2026-12-08T01:00:00Z',
    });
    expect(row.visitCode).toBe('VISIT-000001');
    expect(row.vitals).toEqual({ bp: '120/80', hr: 88, tempC: 37.2 });
    expect(row.physicalExam).toEqual({ lungs: 'clear' });

    const v = (await getVisit(t, row.id))!;
    expect(v._id).toBe(row.id);
    expect(v.patient).toMatchObject({ _id: p, firstName: 'Ana', lastName: 'Reyes', phone: '09171234567' });
    expect(v.provider).toMatchObject({ _id: doc, name: 'Dr. Lim' });
    expect(v.diagnoses).toEqual([
      { _id: expect.any(String), code: 'J06.9', description: 'URTI', primary: true },
      { _id: expect.any(String), description: 'Fever', primary: false },
    ]);
    const tp = v.treatmentPlan as any;
    expect(tp.medications).toEqual([{ _id: expect.any(String), name: 'Paracetamol', dosage: '500mg', quantity: 10 }]);
    expect(tp.procedures[0]).toMatchObject({ name: 'Nebulization', scheduledDate: '2026-12-02T00:00:00.000Z' });
    expect(tp.lifestyle).toEqual([]);
    expect(tp.followUp).toMatchObject({ instructions: 'Return if worse', reminderSent: false });
    expect(v.digitalSignature).toMatchObject({ providerName: 'Dr. Lim', providerId: doc, signedAt: '2026-12-01T03:00:00.000Z' });
    expect(v).toMatchObject({ prescriptions: [], labsOrdered: [], imagingOrdered: [], proceduresPerformed: [], attachments: [] });
    expect(v.contentAuthor).toBe(doc);

    // Codes count on per clinic.
    expect(await nextVisitCode(t)).toBe('VISIT-000002');
    expect(await nextVisitCode(await tenant('b'))).toBe('VISIT-000001');
  });

  it('seeds the code from the highest existing one', async () => {
    const t = await tenant('a');
    const p = await patient([t]);
    await db().insert(visits).values({ id: newId(), tenantId: t, patientId: p, visitCode: 'VISIT-000041' });
    expect(await nextVisitCode(t)).toBe('VISIT-000042');
  });

  it('refuses a half signature and a date that does not parse', async () => {
    const t = await tenant('a');
    const doc = await staff(t);
    const p = await patient([t]);
    const base = { patient: p, provider: doc, contentAuthor: doc };
    await expect(createVisit(t, { ...base, digitalSignature: { providerId: doc, providerName: 'Dr. Lim' } })).rejects.toBeInstanceOf(VisitInputError);
    await expect(createVisit(t, { ...base, followUpDate: 'not a date' })).rejects.toBeInstanceOf(VisitInputError);
    await expect(createVisit(t, { ...base, vitals: { hr: 'fast' } })).rejects.toBeInstanceOf(VisitInputError);
    // An empty signature is no signature.
    const row = await createVisit(t, { ...base, digitalSignature: { providerName: ' ', signatureData: '' } });
    expect(row.digitalSignature).toBeNull();
    expect(await db().select().from(visits)).toHaveLength(1);
  });

  it("doesn't show another clinic's visit, and hides a patient who left", async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const doc = await staff(a);
    const p = await patient([a]);
    const row = await createVisit(a, { patient: p, provider: doc, contentAuthor: doc });
    expect(await getVisit(b, row.id)).toBeNull();
    await db().delete(patientTenants).where(eq(patientTenants.patientId, p));
    expect((await getVisit(a, row.id))!.patient).toBeNull();
  });
});

describe('updating a visit', () => {
  it('replaces the lists given, keeps the rest, and reports the status before', async () => {
    const t = await tenant('a');
    const doc = await staff(t);
    const p = await patient([t]);
    const row = await createVisit(t, {
      patient: p,
      provider: doc,
      contentAuthor: doc,
      status: 'draft',
      diagnoses: [{ code: 'A' }, { code: 'B' }],
      treatmentPlan: { medications: [{ name: 'X' }], followUp: { instructions: 'keep?' } },
      notes: 'kept',
    });

    const saved = (await updateVisit(t, row.id, { status: 'open', diagnoses: [{ code: 'C' }], treatmentPlan: { medications: [] } }))!;
    expect(saved.before).toBe('draft');
    expect(saved.row.status).toBe('open');
    expect(saved.row.notes).toBe('kept');
    // treatmentPlan is replaced whole, as Mongo's $set did.
    expect(saved.row.treatmentPlanFollowUpInstructions).toBeNull();

    const v = (await getVisit(t, row.id))!;
    expect((v.diagnoses as any[]).map((d) => d.code)).toEqual(['C']);
    expect((v.treatmentPlan as any).medications).toEqual([]);

    // A cleared date keeps the stored one.
    const again = (await updateVisit(t, row.id, { date: null }))!;
    expect(again.row.date).toEqual(row.date);

    expect(await updateVisit(await tenant('b'), row.id, { notes: 'x' })).toBeNull();
  });

  it('links only orders of this clinic', async () => {
    const a = await tenant('a');
    const b = await tenant('b');
    const doc = await staff(a);
    const p = await patient([a, b]);
    const row = await createVisit(a, { patient: p, provider: doc, contentAuthor: doc });
    const mine = newId();
    const theirs = newId();
    await db().insert(prescriptions).values([
      { id: mine, tenantId: a, patientId: p },
      { id: theirs, tenantId: b, patientId: p },
    ]);
    await updateVisit(a, row.id, { prescriptions: [mine, theirs, mine, newId()] });
    expect(await visitOrderLinks(row.id)).toEqual({ prescriptions: [mine], labs: [] });
    await updateVisit(a, row.id, { prescriptions: [] });
    expect((await visitOrderLinks(row.id)).prescriptions).toEqual([]);
  });
});

describe('deleting a visit', () => {
  it('lets a queue entry go, but not a prescription', async () => {
    const t = await tenant('a');
    const doc = await staff(t);
    const p = await patient([t]);
    const a = await createVisit(t, { patient: p, provider: doc, contentAuthor: doc });
    const q = newId();
    await db().insert(queues).values({ id: q, tenantId: t, patientId: p, visitId: a.id, queueNumber: 'W-001', queueType: 'walk-in', patientName: 'Ana Reyes' } as any);
    expect(await deleteVisit(await tenant('b'), a.id)).toBe('missing');
    expect(await deleteVisit(t, a.id)).toBe('deleted');
    const [entry] = await db().select({ visitId: queues.visitId }).from(queues).where(eq(queues.id, q));
    expect(entry.visitId).toBeNull();

    const b = await createVisit(t, { patient: p, provider: doc, contentAuthor: doc });
    await db().insert(prescriptions).values({ id: newId(), tenantId: t, patientId: p, visitId: b.id });
    expect(await deleteVisit(t, b.id)).toBe('has-records');
    expect(await getVisit(t, b.id)).not.toBeNull();
  });
});

describe('listing visits', () => {
  it('pages by status then newest, and filters', async () => {
    const t = await tenant('a');
    const doc = await staff(t);
    const other = await staff(t, 'Dr. Tan');
    const ana = await patient([t], 'Ana', 'Reyes');
    const ben = await patient([t], 'Ben', 'Santos');
    const closed = await createVisit(t, { patient: ana, provider: doc, contentAuthor: doc, status: 'closed', date: '2026-12-03T00:00:00Z', diagnoses: [{ code: 'J06.9' }] });
    const open = await createVisit(t, { patient: ben, provider: other, contentAuthor: other, status: 'open', date: '2026-12-01T00:00:00Z' });
    const draft = await createVisit(t, { patient: ana, provider: doc, contentAuthor: doc, status: 'draft', date: '2026-12-02T00:00:00Z' });

    const paged = await listVisits(t, {}, { limit: 2, offset: 0 });
    expect(paged.total).toBe(3);
    expect(paged.rows.map((r) => r._id)).toEqual([open.id, draft.id]);
    expect((await listVisits(t, {}, { limit: 10 })).rows.map((r) => r._id)).toEqual([closed.id, draft.id, open.id]);

    const ids = async (q: Parameters<typeof listVisits>[1]) => (await listVisits(t, q, { limit: 10 })).rows.map((r) => r._id);
    expect(await ids({ diagnosis: 'J06.9' })).toEqual([closed.id]);
    expect(await ids({ providerId: other })).toEqual([open.id]);
    expect(await ids({ search: 'ben' })).toEqual([open.id]);
    expect(await ids({ search: 'ana reyes' })).toEqual([closed.id, draft.id]);
    expect(await ids({ search: open.visitCode! })).toEqual([open.id]);
    expect(await ids({ status: 'draft' })).toEqual([draft.id]);
    expect(await ids({ dateFrom: new Date('2026-12-02T00:00:00Z'), dateTo: new Date('2026-12-02T23:59:59Z') })).toEqual([draft.id]);
    expect(await ids({ search: '50%_' })).toEqual([]);
  });

  it("reads a patient's visits, counts and export", async () => {
    const t = await tenant('a');
    const doc = await staff(t);
    const p = await patient([t]);
    const old = await createVisit(t, { patient: p, provider: doc, contentAuthor: doc, status: 'closed', date: '2026-11-01T00:00:00Z', vitals: { hr: 70 } });
    await createVisit(t, { patient: p, provider: doc, contentAuthor: doc, status: 'cancelled', date: '2026-11-15T00:00:00Z', vitals: { hr: 90 } });
    const now = await createVisit(t, { patient: p, provider: doc, contentAuthor: doc, status: 'open', date: '2026-12-01T00:00:00Z' });

    const history = await patientVisits(t, p, { excludeId: now.id, onOrBefore: now.date, statusNotIn: ['cancelled'], withVitals: true });
    expect(history.map((v) => v._id)).toEqual([old.id]);
    expect(await countPatientVisits(t, p)).toBe(3);
    expect(await countVisitsCreated(t, new Date(Date.now() - 60_000))).toBe(3);

    await addVisitAttachment(t, old.id, { filename: 'xray.png', contentType: 'image/png', size: 5, url: 'data:image/png;base64,AAAA', uploadedById: doc });
    const exported = await exportPatientVisits(t, p);
    expect(exported).toHaveLength(3);
    expect((exported[0].attachments as any[])[0]).toMatchObject({ filename: 'xray.png', url: 'data:image/png;base64,AAAA', uploadedBy: doc });
  });
});

describe('visit files', () => {
  it('adds files in order and serves one with its patient', async () => {
    const t = await tenant('a');
    const doc = await staff(t);
    const p = await patient([t]);
    const v = await createVisit(t, { patient: p, provider: doc, contentAuthor: doc });
    const file = { filename: 'a.pdf', contentType: 'application/pdf', size: 100, url: 'https://x/a.pdf', uploadedById: doc };
    await Promise.all([addVisitAttachment(t, v.id, file), addVisitAttachment(t, v.id, { ...file, filename: 'b.pdf', size: 50 })]);
    expect(await addVisitAttachment(await tenant('b'), v.id, file)).toBe(false);
    expect(await visitAttachmentBytes(v.id)).toBe(150);

    const got = (await getVisit(t, v.id))!;
    const files = got.attachments as any[];
    expect(files).toHaveLength(2);
    expect(files[0].url).toBeUndefined();

    const served = await getVisitAttachment(t, v.id, files[0]._id);
    expect(served).toMatchObject({ patientId: p, file: { url: expect.stringContaining('https://x/') } });
    expect(await getVisitAttachment(await tenant('c'), v.id, files[0]._id)).toBeNull();
  });
});

describe('follow-ups and insights', () => {
  it('lists follow-ups due and not yet reminded', async () => {
    const t = await tenant('a');
    const doc = await staff(t);
    const p = await patient([t]);
    const due = await createVisit(t, { patient: p, provider: doc, contentAuthor: doc, followUpDate: '2026-12-10T02:00:00Z' });
    await createVisit(t, { patient: p, provider: doc, contentAuthor: doc, followUpDate: '2026-12-10T02:00:00Z', status: 'cancelled' });
    const sent = await createVisit(t, { patient: p, provider: doc, contentAuthor: doc, followUpDate: '2026-12-10T02:00:00Z' });
    await db().update(visits).set({ followUpReminderSent: true }).where(eq(visits.id, sent.id));
    const rows = await followUpsDue(t, new Date('2026-12-10T00:00:00Z'), new Date('2026-12-10T23:59:59Z'));
    expect(rows.map((r) => r._id)).toEqual([due.id]);
    expect(rows[0].patient).toMatchObject({ firstName: 'Ana', phone: '09171234567' });
    expect(rows[0].patient).not.toHaveProperty('patientCode');
  });

  it('counts by status, by clinic-local day and by diagnosis', async () => {
    const t = await tenant('a');
    const doc = await staff(t);
    const other = await staff(t, 'Dr. Tan');
    const p = await patient([t]);
    // 23:30 UTC on Dec 1 is Dec 2 in Manila.
    await createVisit(t, { patient: p, provider: doc, contentAuthor: doc, date: '2026-12-01T23:30:00Z', diagnoses: [{ code: 'J06.9', description: 'URTI' }] });
    await createVisit(t, { patient: p, provider: doc, contentAuthor: doc, date: '2026-12-02T01:00:00Z', diagnoses: [{ code: 'J06.9', description: 'later' }, { code: '' }] });
    await createVisit(t, { patient: p, provider: other, contentAuthor: other, date: '2026-12-02T01:00:00Z', status: 'cancelled', diagnoses: [{ code: 'I10' }] });

    const from = new Date('2026-11-01T00:00:00Z');
    const all = await visitInsights(t, { tz: 'Asia/Manila', from30: from, from90: from });
    expect(all.status).toEqual({ open: 2, cancelled: 1 });
    expect(Object.fromEntries(all.perDay)).toEqual({ '2026-12-02': 2 });
    expect(all.diagnoses).toEqual([{ code: 'J06.9', description: 'URTI', count: 2 }]);

    const mine = await visitInsights(t, { providerId: other, tz: 'Asia/Manila', from30: from, from90: from });
    expect(mine.status).toEqual({ cancelled: 1 });
  });
});

describe('patient page appointments', () => {
  it('returns the newest, the total and the next active one', async () => {
    const { appointments } = await import('@/lib/db/schema');
    const t = await tenant('a');
    const p = await patient([t]);
    const mk = (date: string, status: 'scheduled' | 'completed', time = '09:00') =>
      db().insert(appointments).values({ id: newId(), tenantId: t, patientId: p, appointmentDate: new Date(date), appointmentTime: time, status } as any);
    await mk('2026-11-01T00:00:00Z', 'completed');
    await mk('2026-12-20T00:00:00Z', 'scheduled', '10:00');
    await mk('2026-12-15T00:00:00Z', 'scheduled', '08:00');
    const s = await patientAppointmentsSummary(t, p, { recent: 2, from: new Date('2026-12-13T00:00:00Z') });
    expect(s.total).toBe(3);
    expect(s.items.map((a) => (a.appointmentDate as Date).toISOString().slice(0, 10))).toEqual(['2026-12-20', '2026-12-15']);
    expect((s.next!.appointmentDate as Date).toISOString().slice(0, 10)).toBe('2026-12-15');
    expect(s.next).not.toHaveProperty('patient');
  });
});
