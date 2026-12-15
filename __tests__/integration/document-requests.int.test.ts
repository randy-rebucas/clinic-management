import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { documentRequests, patients, patientTenants, roles, tenants, users, visits } from '@/lib/db/schema';
import {
  clinicPatientActive,
  decideDocumentRequest,
  getDocumentRequest,
  listDocumentRequests,
  noteDocumentRequestDownload,
  pendingDocumentRequestCount,
  saveClinicalAbstract,
} from '@/lib/data/document-requests';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], active = true) {
  const id = newId();
  await db().insert(patients).values({ id, firstName: 'Ana', lastName: 'Reyes', patientCode: `P-${id.slice(-5)}`, phone: '09170000000', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female', active });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function user(tenantId: string, name: string) {
  let [role] = await db().select().from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, 'doctor')));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: 'doctor', displayName: 'Doctor', tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name, email: `${id}@x.dev`, password: 'x' });
  return id;
}

async function request(tenantId: string, patientId: string, v: Partial<typeof documentRequests.$inferInsert> = {}) {
  const id = newId();
  await db().insert(documentRequests).values({ id, tenantId, patientId, kind: 'medical_records', requestCode: `MRR-${id.slice(-6)}`, purpose: 'insurance', ...v });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('document requests', () => {
  it('lists by status with patient, visit and names; pending oldest first', async () => {
    const t = await tenant('alpha');
    const other = await tenant('beta');
    const doc = await user(t, 'Dr. Cruz');
    const p = await patient([t]);
    const stranger = await patient([other]);
    const v = newId();
    await db().insert(visits).values({ id: v, tenantId: t, patientId: p, providerId: doc, date: new Date(), visitCode: 'V-1', status: 'closed', treatmentPlanFollowUpInstructions: 'Rest' });
    const older = await request(t, p, { kind: 'medical_certificate', purpose: 'sick_leave', visitId: v, createdAt: new Date('2026-10-01T00:00:00Z') });
    const newer = await request(t, stranger, { kind: 'clinical_abstract', abstractAuthorId: doc, createdAt: new Date('2026-10-02T00:00:00Z') });
    const done = await request(t, p, { status: 'released', decidedById: doc, kind: 'medical_records', periodFrom: '2026-01-01' });
    await request(other, stranger);

    const pending = await listDocumentRequests(t, { status: 'pending', limit: 200 });
    expect(pending.map((r) => r._id)).toEqual([older, newer]);
    expect(pending[0].patient).toMatchObject({ _id: p, firstName: 'Ana' });
    expect(pending[0].visit).toMatchObject({ _id: v, visitCode: 'V-1', status: 'closed', provider: 'Dr. Cruz', followUpInstructions: 'Rest' });
    expect(pending[1].patient).toBeNull(); // not a patient of this clinic
    expect(pending[1].abstractAuthor).toEqual({ _id: doc, name: 'Dr. Cruz' });
    expect((await listDocumentRequests(t, { status: 'pending', kind: 'clinical_abstract', limit: 200 })).map((r) => r._id)).toEqual([newer]);
    const released = await listDocumentRequests(t, { status: 'released', limit: 200 });
    expect(released.map((r) => r._id)).toEqual([done]);
    expect(released[0]).toMatchObject({ decidedBy: { _id: doc, name: 'Dr. Cruz' }, periodFrom: '2026-01-01' });
    expect(await pendingDocumentRequestCount(t)).toBe(2);
  });

  it('loads one request in the Mongo shape, by clinic or by id alone', async () => {
    const t = await tenant('alpha');
    const doc = await user(t, 'Dr. Cruz');
    const p = await patient([t]);
    const id = await request(t, p, { decidedById: doc, status: 'released' });
    expect(await getDocumentRequest(t, id)).toMatchObject({ _id: id, tenantId: t, patient: p, kind: 'medical_records', decidedBy: { _id: doc, name: 'Dr. Cruz' }, downloadCount: 0 });
    expect(await getDocumentRequest(t, id, { names: false })).toMatchObject({ decidedBy: doc });
    expect(await getDocumentRequest(null, id)).toMatchObject({ _id: id });
    expect(await getDocumentRequest(await tenant('beta'), id)).toBeNull();
    expect(await getDocumentRequest(t, id, { kind: 'clinical_abstract' })).toBeNull();
    expect(await getDocumentRequest(t, 'bad')).toBeNull();
  });

  it('decides only from the expected status, saves abstracts while pending, counts downloads', async () => {
    const t = await tenant('alpha');
    const doc = await user(t, 'Dr. Cruz');
    const p = await patient([t]);
    const inactive = await patient([t], false);
    expect(await clinicPatientActive(t, p)).toBe(true);
    expect(await clinicPatientActive(t, inactive)).toBe(false);
    expect(await clinicPatientActive(await tenant('beta'), p)).toBe(false);

    const abs = await request(t, p, { kind: 'clinical_abstract' });
    const savedAt = new Date();
    expect(await saveClinicalAbstract(t, abs, { diagnosis: 'Flu' }, doc, savedAt)).toBe(true);
    expect(await getDocumentRequest(t, abs)).toMatchObject({ abstract: { diagnosis: 'Flu' }, abstractAuthor: { _id: doc }, abstractSavedAt: savedAt });

    const now = new Date();
    const released = await decideDocumentRequest(t, abs, 'pending', { status: 'released', decidedById: doc, decidedAt: now, availableUntil: new Date(now.getTime() + 1000) });
    expect(released).toMatchObject({ status: 'released', decidedById: doc });
    expect(await decideDocumentRequest(t, abs, 'pending', { status: 'declined', decidedById: doc, decidedAt: now })).toBeNull();
    expect(await saveClinicalAbstract(t, abs, { diagnosis: 'x' }, doc, now)).toBe(false);

    await noteDocumentRequestDownload(abs);
    await noteDocumentRequestDownload(abs);
    expect(await getDocumentRequest(t, abs)).toMatchObject({ downloadCount: 2, lastDownloadedAt: expect.any(Date) });
  });
});
