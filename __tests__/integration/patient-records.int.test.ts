import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { patientGuardians, patients, patientTenants, roles, tenants, users } from '@/lib/db/schema';
import { createPatientNote, deletePatientNote, getPatientNote, listPatientNotes, updatePatientNote } from '@/lib/data/patient-notes';
import {
  addPatientAttachment,
  attachmentDoc,
  getClinicPatient,
  getOwnPatientAttachment,
  patientAttachmentBytes,
  patientContacts,
  removeOwnPatientAttachment,
} from '@/lib/data/patients';
import { dependentsAtClinic, guardianLinksOn } from '@/lib/data/patient-family';
import { clinicsPublicInfo } from '@/lib/data/tenants';
import { resetDb } from './db';

const db = () => getDb();

let clinicA: string;
let clinicB: string;
let ann: string;
let bob: string;

async function tenant(name: string, displayName?: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name, subdomain: name, displayName });
  return id;
}

async function user(name: string, tenantId: string) {
  const id = newId();
  const [existing] = await db().select({ id: roles.id }).from(roles).where(eq(roles.tenantId, tenantId));
  const roleId = existing?.id ?? newId();
  if (!existing) await db().insert(roles).values({ id: roleId, name: 'doctor', displayName: 'Doctor', tenantId } as typeof roles.$inferInsert);
  await db().insert(users).values({ id, name, email: `${name.toLowerCase()}@x.dev`, password: 'x', tenantId, roleId });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName: 'Maria',
    lastName: 'Santos',
    dateOfBirth: new Date('1990-03-04T00:00:00Z'),
    sex: 'female',
    phone: '09171234567',
    ...extra,
  });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

beforeEach(async () => {
  await resetDb();
  clinicA = await tenant('north', 'North Clinic');
  clinicB = await tenant('south');
  ann = await user('Ann', clinicA);
  bob = await user('Bob', clinicA);
});
afterAll(closeDb);

describe('patient notes', () => {
  const note = (patientId: string, author: string, visibility: 'private' | 'internal' | 'shared', content: string, tenantId = clinicA) =>
    createPatientNote({ tenantId, patientId, author: { userId: author, name: 'Dr. X', role: 'doctor' }, content, visibility, priority: 'normal', tags: [] });

  it('shows shared, internal and the reader’s own private notes, newest first, with the total', async () => {
    const p = await patient([clinicA, clinicB]);
    await note(p, ann, 'internal', 'one');
    await note(p, ann, 'private', 'ann private');
    await note(p, bob, 'private', 'bob private');
    await note(p, bob, 'shared', 'four');
    await note(p, ann, 'internal', 'other clinic', clinicB);

    const all = await listPatientNotes({ tenantId: clinicA, patientId: p, readerId: ann, limit: 50, skip: 0 });
    expect(all.total).toBe(3);
    expect(all.notes.map((n) => n.content).sort()).toEqual(['ann private', 'four', 'one']);
    expect(all.notes[0].createdAt.getTime()).toBeGreaterThanOrEqual(all.notes[2].createdAt.getTime());

    const page = await listPatientNotes({ tenantId: clinicA, patientId: p, readerId: ann, limit: 2, skip: 2 });
    expect(page).toMatchObject({ total: 3 });
    expect(page.notes).toHaveLength(1);
    expect((await listPatientNotes({ tenantId: clinicA, patientId: p, readerId: ann, limit: 2, skip: 10 })).total).toBe(3);

    expect((await listPatientNotes({ tenantId: clinicA, patientId: p, readerId: bob, visibility: 'private', limit: 50, skip: 0 })).notes.map((n) => n.content)).toEqual(['bob private']);
    expect((await listPatientNotes({ tenantId: clinicA, patientId: p, readerId: bob, visibility: 'shared', limit: 50, skip: 0 })).notes.map((n) => n.content)).toEqual(['four']);
  });

  it('keeps the Mongo shape, edits and deletes within the clinic', async () => {
    const p = await patient([clinicA]);
    const created = await note(p, ann, 'internal', 'hello');
    expect(created).toMatchObject({ patient: p, author: { userId: ann, name: 'Dr. X', role: 'doctor' }, content: 'hello', visibility: 'internal', priority: 'normal', tags: [], tenantId: clinicA });
    expect(created).not.toHaveProperty('attachments');

    expect(await getPatientNote(clinicB, p, created._id)).toBeNull();
    expect(await getPatientNote(clinicA, newId(), created._id)).toBeNull();
    const updated = await updatePatientNote(created._id, { content: 'edited', tags: ['bp'] });
    expect(updated).toMatchObject({ content: 'edited', tags: ['bp'], visibility: 'internal' });
    expect(updated!.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());

    expect(await deletePatientNote(created._id)).toBe(true);
    expect(await getPatientNote(clinicA, p, created._id)).toBeNull();
  });
});

describe('patient files', () => {
  const file = (name: string, size = 10) => ({ filename: name, contentType: 'application/pdf', size, url: `data:application/pdf;base64,${name}`, uploadedById: ann });

  it('appends files in order, also when uploaded at once, and counts their bytes', async () => {
    const p = await patient([clinicA]);
    await Promise.all([addPatientAttachment(clinicA, p, file('a.pdf', 100)), addPatientAttachment(clinicA, p, file('b.pdf', 50))]);
    const c = await addPatientAttachment(clinicA, p, { ...file('c.pdf', 5), notes: 'lab' });
    expect(c).toMatchObject({ position: 2, tenantId: clinicA, notes: 'lab', uploadedById: ann });
    expect(await patientAttachmentBytes(p)).toBe(155);

    const { url: _url, ...doc } = attachmentDoc(c!);
    expect(doc).toMatchObject({ _id: c!.id, filename: 'c.pdf', uploadedBy: ann, tenantId: clinicA });
    expect(doc).not.toHaveProperty('position');

    expect(await addPatientAttachment(clinicB, p, file('x.pdf'))).toBeNull(); // not a patient there
  });

  it('opens and removes only the clinic’s own files, while the patient is still at that clinic', async () => {
    const p = await patient([clinicA, clinicB]);
    const mine = (await addPatientAttachment(clinicA, p, file('mine.pdf')))!;
    const theirs = (await addPatientAttachment(clinicB, p, file('theirs.pdf')))!;

    expect((await getOwnPatientAttachment(clinicA, p, mine.id))?.url).toBe(mine.url);
    expect(await getOwnPatientAttachment(clinicA, p, theirs.id)).toBeNull();
    expect(await removeOwnPatientAttachment(clinicA, p, theirs.id)).toBeNull();

    // The clinic sees only its own files on the record.
    expect(((await getClinicPatient(clinicA, p))?.attachments as { filename: string }[]).map((f) => f.filename)).toEqual(['mine.pdf']);

    await db().delete(patientTenants).where(eq(patientTenants.tenantId, clinicB));
    expect(await getOwnPatientAttachment(clinicB, p, theirs.id)).toBeNull();

    expect((await removeOwnPatientAttachment(clinicA, p, mine.id))?.url).toBe(mine.url);
    expect(await getOwnPatientAttachment(clinicA, p, mine.id)).toBeNull();
  });
});

describe('family and clinic reads', () => {
  it('lists the links on a record and the clinic’s records a guardian manages, inactive ones too', async () => {
    const parent = await patient([clinicA]);
    const kid = await patient([clinicA], { firstName: 'Juan', dateOfBirth: new Date('2016-06-01T00:00:00Z') });
    const oldKid = await patient([clinicA], { firstName: 'Old', active: false });
    const elsewhere = await patient([clinicB], { firstName: 'Far' });
    const t0 = new Date('2026-01-01T00:00:00Z');
    await db().insert(patientGuardians).values([
      { patientId: kid, guardianPatientId: parent, relationship: 'child', source: 'phone', addedAt: t0 },
      { patientId: kid, guardianPatientId: parent, relationship: 'other', source: 'clinic', tenantId: clinicA, addedAt: new Date(t0.getTime() + 1000) },
      { patientId: oldKid, guardianPatientId: parent, relationship: 'child', source: 'clinic', tenantId: clinicA, addedAt: t0 },
      { patientId: elsewhere, guardianPatientId: parent, relationship: 'child', source: 'clinic', tenantId: clinicB, addedAt: t0 },
    ]);

    expect((await guardianLinksOn(kid)).map((g) => [g.guardianId, g.relationship, g.source, g.tenantId])).toEqual([
      [parent, 'child', 'phone', null],
      [parent, 'other', 'clinic', clinicA],
    ]);
    const deps = await dependentsAtClinic(parent, clinicA, 50);
    expect(deps.map((d) => [d._id, d.relationship, d.source]).sort()).toEqual([
      [kid, 'child', 'phone'],
      [oldKid, 'child', 'clinic'],
    ].sort());
  });

  it('gives public clinic info and scoped contact basics', async () => {
    expect(await clinicsPublicInfo([clinicB, clinicA, 'nope'])).toEqual(
      expect.arrayContaining([
        { _id: clinicA, name: 'north', displayName: 'North Clinic', subdomain: 'north' },
        { _id: clinicB, name: 'south', subdomain: 'south' },
      ])
    );
    const p = await patient([clinicB]);
    expect(await patientContacts([p], { tenantId: clinicA })).toEqual([]);
    expect(await patientContacts([p.toUpperCase()], { tenantId: clinicB })).toHaveLength(1);
  });
});
