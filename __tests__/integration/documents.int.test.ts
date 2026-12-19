import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { documents, patientAttachments, patients, patientTenants, roles, tenants, users, visitAttachments, visits } from '@/lib/db/schema';
import {
  createDocument,
  documentEditColumns,
  documentFields,
  documentInsights,
  documentsToDelete,
  getDocumentDetail,
  getDocumentRow,
  listDocuments,
  markDocumentDeleted,
  markDocumentScanned,
  pendingFileRemovals,
  setDocumentFileFields,
  storageBreakdown,
  storageTotals,
  updateDocument,
  type NewDocument,
} from '@/lib/data/documents';
import { resetDb } from './db';

const db = () => getDb();
const DAY = 86_400_000;
const NOW = new Date();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function patient(clinics: string[], firstName = 'Ana', lastName = 'Reyes') {
  const id = newId();
  await db().insert(patients).values({ id, firstName, lastName, patientCode: `P-${id.slice(-5)}`, phone: '09170000000', dateOfBirth: new Date('1990-05-01T00:00:00Z'), sex: 'female' });
  if (clinics.length) await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function user(tenantId: string, name = 'Nina') {
  let [role] = await db().select().from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, 'nurse')));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: 'nurse', displayName: 'Nurse', tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name, email: `${id}@x.dev`, password: 'x' });
  return id;
}

const file = (v: Partial<NewDocument> = {}): NewDocument => ({
  title: 'Scan',
  category: 'other',
  documentType: 'pdf',
  filename: 'scan.pdf',
  originalFilename: 'scan.pdf',
  contentType: 'application/pdf',
  size: 1000,
  url: 'data:application/pdf;base64,AAAA',
  ...v,
});

beforeEach(resetDb);
afterAll(closeDb);

describe('documents', () => {
  it('creates with the next code and answers without the file', async () => {
    const t = await tenant('alpha');
    await db().insert(documents).values({ id: newId(), tenantId: t, ...file(), documentCode: 'DOC-000009' });
    const a = await createDocument(t, file({ medicalCertificatePurpose: 'Work', tags: ['x'] }));
    expect(a.documentCode).toBe('DOC-000010');
    expect((await createDocument(t, file())).documentCode).toBe('DOC-000011');
    expect(documentFields(a)).toMatchObject({ _id: a.id, medicalCertificate: { purpose: 'Work' }, tags: ['x'] });
    const detail = await getDocumentDetail(t, a.id);
    expect(detail).not.toHaveProperty('url');
    expect(detail).not.toHaveProperty('ocrText');
    expect(detail).not.toHaveProperty('metadata');
  });

  it('lists with filters, search and the clinic’s links', async () => {
    const t = await tenant('alpha');
    const other = await tenant('beta');
    const u = await user(t);
    const p = await patient([t], 'Maria', 'Santos');
    const stranger = await patient([other], 'Zed', 'Ko');
    const v = newId();
    await db().insert(visits).values({ id: v, tenantId: t, patientId: p, date: NOW, visitCode: 'V-9' });
    const at = (days: number) => new Date(NOW.getTime() - days * DAY);
    const a = await createDocument(t, file({ title: 'Chest X-ray', category: 'imaging', patientId: p, visitId: v, uploadedById: u, uploadDate: at(1), tags: ['lungs'] }));
    const b = await createDocument(t, file({ title: 'Old cert', category: 'medical_certificate', medicalCertificateValidUntil: at(-3), uploadDate: at(2), isConfidential: true }));
    const c = await createDocument(t, file({ title: 'Archived', status: 'archived', patientId: stranger, uploadDate: at(3) }));
    await createDocument(t, file({ title: 'Gone', status: 'deleted', uploadDate: at(4) }));
    await createDocument(other, file({ title: 'Chest X-ray' }));

    const ids = async (f: Parameters<typeof listDocuments>[1]) => (await listDocuments(t, f, { offset: 0, limit: 20 })).rows.map((r) => r._id);
    expect(await ids({})).toEqual([a.id, b.id]);
    expect(await ids({ status: 'all' })).toEqual([a.id, b.id, c.id]);
    expect(await ids({ status: 'archived' })).toEqual([c.id]);
    expect(await ids({ patientId: p })).toEqual([a.id]);
    expect(await ids({ visitId: v })).toEqual([a.id]);
    expect(await ids({ category: 'imaging' })).toEqual([a.id]);
    expect(await ids({ unfiled: true })).toEqual([b.id]);
    expect(await ids({ confidential: true })).toEqual([b.id]);
    expect(await ids({ expiringBy: new Date(NOW.getTime() + 30 * DAY) })).toEqual([b.id]);
    expect(await ids({ search: 'x-ray' })).toEqual([a.id]);
    expect(await ids({ search: 'lung' })).toEqual([a.id]);
    expect(await ids({ search: 'maria san' })).toEqual([a.id]);
    expect(await ids({ status: 'all', search: 'zed' })).toEqual([]); // not a patient of this clinic
    expect(await ids({ patientId: 'nope' })).toEqual([]);

    const { rows, total } = await listDocuments(t, { status: 'all' }, { offset: 1, limit: 1 });
    expect(total).toBe(3);
    expect(rows.map((r) => r._id)).toEqual([b.id]);
    const [first] = (await listDocuments(t, {}, { offset: 0, limit: 1 })).rows;
    expect(first.patient).toEqual({ _id: p, firstName: 'Maria', lastName: 'Santos', patientCode: expect.any(String) });
    expect(first.uploadedBy).toEqual({ _id: u, name: 'Nina' });
    expect(first.visit).toMatchObject({ _id: v, visitCode: 'V-9' });
    const [archived] = (await listDocuments(t, { status: 'archived' }, { offset: 0, limit: 1 })).rows;
    expect(archived.patient).toBeNull();
  });

  it('edits, scans and deletes, keeping the record', async () => {
    const t = await tenant('alpha');
    const u = await user(t);
    const p = await patient([t]);
    const d = await createDocument(t, file({ patientId: p, metadata: { cloudinaryPublicId: 'pid' }, ocrText: 'old', thumbnailUrl: 'x' }));

    const edited = await updateDocument(t, d.id, documentEditColumns({ title: 'Renamed', patient: null, tags: ['a'], medicalCertificate: { purpose: 'School' } }), u);
    expect(edited).toMatchObject({ title: 'Renamed', tags: ['a'], medicalCertificate: { purpose: 'School' }, lastModifiedBy: u });
    expect(edited).not.toHaveProperty('patient');
    expect(await markDocumentScanned(t, d.id, 'text', u)).toMatchObject({ _id: d.id, scanned: true });

    expect(await markDocumentDeleted(t, d.id, u, { 'metadata.cloudinaryPublicId': 'pid', 'metadata.cloudinaryResourceType': 'raw' })).toMatchObject({ _id: d.id, status: 'deleted' });
    const row = await getDocumentRow(t, d.id);
    expect(row).toMatchObject({ status: 'deleted', url: 'removed:', ocrText: null, thumbnailUrl: null, metadata: { cloudinaryPublicId: 'pid', cloudinaryResourceType: 'raw' } });
    expect(await updateDocument(t, d.id, { title: 'x' }, u)).toBeNull();
    expect(await getDocumentDetail(t, d.id)).toBeNull();
    expect(await documentsToDelete(t, [d.id])).toEqual([]);

    expect((await pendingFileRemovals(t, 10)).map((x) => x._id)).toEqual([d.id]);
    await setDocumentFileFields(d.id, { 'metadata.fileRemovedAt': NOW });
    expect(await pendingFileRemovals(t, 10)).toEqual([]);
    expect((await getDocumentRow(t, d.id))?.metadata).toMatchObject({ cloudinaryPublicId: 'pid', fileRemovedAt: NOW.toISOString() });
  });

  it('insights and storage figures', async () => {
    const t = await tenant('alpha');
    const u = await user(t);
    const p = await patient([t], 'Lea', 'Cruz');
    await createDocument(t, file({ category: 'imaging', size: 100, patientId: p, expiryDate: new Date(NOW.getTime() - DAY), url: 'https://res.cloudinary.com/x/a.pdf' }));
    await createDocument(t, file({ category: 'other', size: 50, medicalCertificateValidUntil: new Date(NOW.getTime() + 5 * DAY), isConfidential: true }));
    await createDocument(t, file({ status: 'archived', size: 25, uploadDate: new Date(NOW.getTime() - 60 * DAY) }));
    await createDocument(t, file({ status: 'deleted', size: 999, uploadDate: new Date(NOW.getTime() - 100 * DAY) }));
    const v = newId();
    await db().insert(visits).values({ id: v, tenantId: t, patientId: p, date: NOW });
    await db().insert(visitAttachments).values({ id: newId(), visitId: v, position: 0, filename: 'a', size: 10, url: 'data:x' });
    await db().insert(patientAttachments).values([
      { id: newId(), patientId: p, position: 0, filename: 'b', size: 7, url: 'https://res.cloudinary.com/b', tenantId: t, uploadedById: u },
      { id: newId(), patientId: p, position: 1, filename: 'c', size: 1000, url: 'https://res.cloudinary.com/c', tenantId: null },
    ]);

    const x = await documentInsights(t, NOW, new Date(NOW.getTime() + 30 * DAY));
    expect(x).toMatchObject({ active: 2, archived: 1, bytes: 175, confidential: 1, byCategory: { imaging: 1, other: 1 } });
    expect(x.unfiled.count).toBe(1);
    expect(x.expiring).toMatchObject({ expired: 1, soon: 1 });
    expect(x.expiring.next.map((n) => n.patientName)).toEqual(['Lea Cruz', null]);

    expect(await storageTotals(t)).toEqual({
      documentsBytes: 175,
      documentsCloudinaryBytes: 100,
      attachments: [
        { total: 7, base64: 0 },
        { total: 10, base64: 10 },
        { total: 0, base64: 0 },
      ],
    });
    const b = await storageBreakdown(t, NOW);
    expect(b.documents).toEqual({ count: 4, bytes: 1174 });
    expect(b.byStatus).toEqual({ active: { count: 2, bytes: 150 }, archived: { count: 1, bytes: 25 }, deleted: { count: 1, bytes: 999 } });
    expect(b.byAge).toEqual({ recent: { count: 2, bytes: 150 }, old: { count: 1, bytes: 25 }, veryOld: { count: 1, bytes: 999 } });
    expect(b.patientAttachments).toEqual({ count: 1, bytes: 7 });
    expect(b.visitAttachments).toEqual({ count: 1, bytes: 10 });
  });
});
