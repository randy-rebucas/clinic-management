import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';

vi.mock('@/lib/document-file', () => ({
  removeDocumentFile: vi.fn(async (doc: { url?: string }) =>
    doc.url?.includes('stuck')
      ? { gone: false, fields: { 'metadata.cloudinaryPublicId': 'docs/stuck', 'metadata.cloudinaryResourceType': 'raw' } }
      : { gone: true, fields: {} }
  ),
}));
vi.mock('@/lib/attachment-file', () => ({ deleteStoredAttachment: vi.fn(async () => {}) }));
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn(async () => ({ automationSettings: { autoDataRetention: true } })) }));

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  appointments,
  auditLogs,
  documents,
  emcrAccounts,
  invoices,
  membershipReferrals,
  memberships,
  patientAttachments,
  patientGuardians,
  patientNotes,
  patientPreExistingConditions,
  patientTenants,
  patients,
  referrals,
  roles,
  tenants,
  users,
  visitAttachments,
  visits,
  waitlistEntries,
} from '@/lib/db/schema';
import {
  ANONYMIZED_BIRTH_DATE,
  PATIENT_MENTIONS,
  PATIENT_PARTS,
  PATIENT_RECORDS,
  PATIENT_REFS_KEPT,
  erasePatientAtClinic,
} from '@/lib/patient-erasure';
import { deleteStoredAttachment } from '@/lib/attachment-file';
import { auditInsights, auditLogPage, patientAccessLog } from '@/lib/data/audit';
import { buildAuditFilter, shapeAuditRows } from '@/lib/audit-log-query';
import { applyDataRetentionPolicy } from '@/lib/automations/data-retention';
import { flaggedRetentionCounts } from '@/lib/data/retention';
import { resetDb } from './db';

const db = () => getDb();
const DAY = 86_400_000;

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: `${subdomain} clinic`, subdomain, email: `${subdomain}@clinic.ph` });
  return id;
}

async function staff(tenantId: string, name = 'Dra. Cruz') {
  let [role] = await db().select().from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, 'admin')));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: 'admin', displayName: 'Admin', tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name, email: `${id}@x.dev`, password: 'x' });
  return id;
}

async function patient(clinics: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName: 'Ana',
    middleName: 'Luna',
    lastName: 'Reyes',
    dateOfBirth: new Date('1990-05-01T00:00:00Z'),
    sex: 'female',
    phone: '09171234567',
    email: 'ana@example.com',
    addressStreet: '1 Mabini St',
    addressCity: 'Cebu',
    allergies: ['penicillin'] as any,
    password: 'hash',
    passwordTenantId: clinics[0],
    ...extra,
  });
  await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

/** A visit with an attached file, an appointment, an invoice on the visit, a note, a document and a membership. */
async function records(tenantId: string, patientId: string, authorId: string, docUrl = 'https://res.cloudinary.com/x/raw/upload/v1/docs/a.pdf') {
  const visitId = newId();
  await db().insert(visits).values({ id: visitId, tenantId, patientId, visitType: 'consultation', notes: 'Ana says…' });
  await db().insert(visitAttachments).values({ id: newId(), visitId, tenantId, position: 0, filename: 'x.jpg', url: 'https://res.cloudinary.com/x/image/upload/v1/visit.jpg' });
  const apptId = newId();
  await db().insert(appointments).values({ id: apptId, tenantId, patientId });
  const invoiceId = newId();
  await db().insert(invoices).values({ id: invoiceId, tenantId, patientId, visitId, invoiceNumber: `INV-${invoiceId.slice(-4)}`, total: 500 });
  await db().insert(patientNotes).values({ id: newId(), tenantId, patientId, authorUserId: authorId, authorName: 'A', authorRole: 'admin', content: 'Note' });
  const docId = newId();
  await db().insert(documents).values({
    id: docId,
    tenantId,
    patientId,
    title: 'Scan',
    category: 'other',
    documentType: 'pdf',
    filename: 'a.pdf',
    originalFilename: 'a.pdf',
    contentType: 'application/pdf',
    size: 10,
    url: docUrl,
    status: 'active',
  } as any);
  const membershipId = newId();
  await db().insert(memberships).values({ id: membershipId, tenantId, patientId, tier: 'bronze' } as any);
  return { visitId, apptId, invoiceId, docId, membershipId };
}

const count = async (table: any, where: any) => (await db().select().from(table).where(where)).length;

let A: string;
let B: string;
let adminA: string;

beforeEach(async () => {
  await resetDb();
  vi.mocked(deleteStoredAttachment).mockClear();
  A = await tenant('alpha');
  B = await tenant('beta');
  adminA = await staff(A);
});
afterAll(closeDb);

describe('patient erasure coverage', () => {
  it('handles every column that points at a patient', async () => {
    const rows = (await db().execute(sql`
      select tc.table_name || '.' || kcu.column_name as ref
      from information_schema.table_constraints tc
      join information_schema.key_column_usage kcu on kcu.constraint_name = tc.constraint_name
      join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name
      where tc.constraint_type = 'FOREIGN KEY' and ccu.table_name = 'patients' and ccu.column_name = 'id'
      union
      select table_name || '.' || column_name from information_schema.columns
      where table_schema = 'public' and column_name in ('patient_id', 'data_subject')`)) as unknown as Array<{ ref: string }>;
    const handled = new Set([
      ...Object.entries(PATIENT_RECORDS).map(([t, c]) => `${t}.${c}`),
      ...PATIENT_MENTIONS,
      ...PATIENT_REFS_KEPT,
      ...PATIENT_PARTS,
    ]);
    // A new table that links to a patient must be added to lib/data/patient-erasure.ts.
    expect(rows.map((r) => r.ref).filter((r) => !handled.has(r)).sort()).toEqual([]);
  });

  it('only erases records the clinic owns', async () => {
    const rows = (await db().execute(sql`
      select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenant_id'`)) as unknown as Array<{ table_name: string }>;
    const withTenant = new Set(rows.map((r) => r.table_name));
    for (const table of Object.keys(PATIENT_RECORDS)) expect([table, withTenant.has(table)]).toEqual([table, true]);
  });
});

describe('delete mode', () => {
  it('removes the clinic’s records, keeps invoices with the buyer, and deletes the record', async () => {
    const P = await patient([A]);
    const r = await records(A, P, adminA);
    // Another patient's waitlist entry filled by this patient's appointment: the link goes, the entry stays.
    const other = await patient([A], { firstName: 'Ben' });
    const entry = newId();
    await db().insert(waitlistEntries).values({ id: entry, tenantId: A, patientId: other, filledAppointmentId: r.apptId, status: 'filled' });
    await db().insert(memberships).values({ id: newId(), tenantId: A, patientId: other, tier: 'bronze', referredById: P } as any);
    await db().insert(auditLogs).values({ id: newId(), tenantId: A, action: 'view', resource: 'patient', dataSubject: P });

    const result = await erasePatientAtClinic(A, P, 'delete');
    expect(result).toEqual({ mode: 'delete', detachedOnly: false, filesNotRemoved: [] });

    expect(await count(patients, eq(patients.id, P))).toBe(0);
    expect(await count(visits, eq(visits.id, r.visitId))).toBe(0);
    expect(await count(appointments, eq(appointments.id, r.apptId))).toBe(0);
    expect(await count(documents, eq(documents.id, r.docId))).toBe(0);
    expect(await count(memberships, eq(memberships.id, r.membershipId))).toBe(0);
    const [inv] = await db().select().from(invoices).where(eq(invoices.id, r.invoiceId));
    expect(inv).toMatchObject({ patientId: null, visitId: null, billedTo: { name: 'Ana Luna Reyes', address: { street: '1 Mabini St', city: 'Cebu' } } });
    const [w] = await db().select().from(waitlistEntries).where(eq(waitlistEntries.id, entry));
    expect(w.filledAppointmentId).toBeNull();
    expect((await db().select().from(memberships).where(eq(memberships.patientId, other)))[0].referredById).toBeNull();
    // The audit trail keeps the subject.
    expect(await count(auditLogs, eq(auditLogs.dataSubject, P))).toBe(1);
    expect(deleteStoredAttachment).toHaveBeenCalledWith('https://res.cloudinary.com/x/image/upload/v1/visit.jpg');
  });

  it('only detaches a record other clinics share, with this clinic’s sign-in and files', async () => {
    const P = await patient([A, B]);
    await records(A, P, adminA);
    const adminB = await staff(B);
    const rB = await records(B, P, adminB);
    await db().insert(patientAttachments).values([
      { id: newId(), patientId: P, tenantId: A, position: 0, filename: 'a', url: 'https://res.cloudinary.com/x/image/upload/v1/pa.jpg' },
      { id: newId(), patientId: P, tenantId: B, position: 1, filename: 'b', url: 'https://res.cloudinary.com/x/image/upload/v1/pb.jpg' },
    ]);

    const result = await erasePatientAtClinic(A, P, 'delete');
    expect(result.detachedOnly).toBe(true);
    const [row] = await db().select().from(patients).where(eq(patients.id, P));
    expect(row).toMatchObject({ firstName: 'Ana', password: null, passwordTenantId: null });
    expect((await db().select().from(patientTenants).where(eq(patientTenants.patientId, P))).map((t) => [t.tenantId, t.position])).toEqual([[B, 0]]);
    expect((await db().select().from(patientAttachments).where(eq(patientAttachments.patientId, P))).map((a) => a.tenantId)).toEqual([B]);
    expect(await count(visits, and(eq(visits.tenantId, A), eq(visits.patientId, P)))).toBe(0);
    expect(await count(visits, eq(visits.id, rB.visitId))).toBe(1);
    expect(deleteStoredAttachment).toHaveBeenCalledWith('https://res.cloudinary.com/x/image/upload/v1/pa.jpg');
    expect(deleteStoredAttachment).not.toHaveBeenCalledWith('https://res.cloudinary.com/x/image/upload/v1/pb.jpg');
  });

  it('anonymizes the record instead when the patient’s own eMCR account points at it, and keeps a document whose file is stuck', async () => {
    const P = await patient([A]);
    const r = await records(A, P, adminA, 'https://res.cloudinary.com/x/raw/upload/v1/docs/stuck.pdf');
    await db().insert(emcrAccounts).values({ id: newId(), phone: '+639171234567', selfPatientId: P });

    const result = await erasePatientAtClinic(A, P, 'delete');
    expect(result.filesNotRemoved).toEqual(['docs/stuck']);
    const [row] = await db().select().from(patients).where(eq(patients.id, P));
    expect(row).toMatchObject({ firstName: '[ANONYMIZED]', email: null, password: null, active: false });
    const [doc] = await db().select().from(documents).where(eq(documents.id, r.docId));
    expect(doc).toMatchObject({ status: 'deleted', patientId: null, title: 'Removed', metadata: { cloudinaryPublicId: 'docs/stuck' } });
  });
});

describe('anonymize mode', () => {
  it('keeps the medical record but removes who it is about', async () => {
    const P = await patient([A]);
    const r = await records(A, P, adminA);
    await db().insert(patientGuardians).values({ id: newId(), patientId: P, guardianPatientId: P, relationship: 'self', source: 'clinic', tenantId: A } as any);
    const [{ sessionVersion: before }] = await db().select().from(patients).where(eq(patients.id, P));

    await erasePatientAtClinic(A, P, 'anonymize');
    const [row] = await db().select().from(patients).where(eq(patients.id, P));
    expect(row).toMatchObject({
      firstName: '[ANONYMIZED]',
      lastName: '[ANONYMIZED]',
      middleName: null,
      email: null,
      password: null,
      dateOfBirth: ANONYMIZED_BIRTH_DATE,
      sex: 'female',
      allergies: ['penicillin'],
      active: false,
    });
    expect(row.sessionVersion).toBe(before + 1);
    const [visit] = await db().select().from(visits).where(eq(visits.id, r.visitId));
    expect(visit.notes).toBe('[Data anonymized]');
    expect(await count(visitAttachments, eq(visitAttachments.visitId, r.visitId))).toBe(0);
    expect(await count(documents, eq(documents.id, r.docId))).toBe(0);
    expect(await count(patientGuardians, eq(patientGuardians.patientId, P))).toBe(0);
    expect(await count(invoices, eq(invoices.id, r.invoiceId))).toBe(1);
    expect(await count(memberships, eq(memberships.id, r.membershipId))).toBe(1);
  });

  it('moves a shared patient’s records at this clinic to an anonymous stand-in', async () => {
    const P = await patient([A, B]);
    await db().insert(patientPreExistingConditions).values({ id: newId(), patientId: P, position: 0, condition: 'Asthma' });
    const r = await records(A, P, adminA);
    const referrer = newId();
    await db().insert(referrals).values({ id: referrer, tenantId: A, type: 'patient_to_patient', patientId: P, referringPatientId: P, reason: 'x' } as any);
    const sponsor = await patient([A], { firstName: 'Ben' });
    await db().insert(membershipReferrals).values({ membershipId: r.membershipId, patientId: sponsor });

    await erasePatientAtClinic(A, P, 'anonymize');

    const [visit] = await db().select().from(visits).where(eq(visits.id, r.visitId));
    const standIn = visit.patientId;
    expect(standIn).not.toBe(P);
    const [s] = await db().select().from(patients).where(eq(patients.id, standIn));
    expect(s).toMatchObject({ firstName: '[ANONYMIZED]', sex: 'female', allergies: ['penicillin'], email: null });
    expect((await db().select().from(patientPreExistingConditions).where(eq(patientPreExistingConditions.patientId, standIn))).map((c) => c.condition)).toEqual(['Asthma']);
    expect((await db().select().from(patientTenants).where(eq(patientTenants.patientId, standIn))).map((t) => t.tenantId)).toEqual([A]);
    expect((await db().select().from(invoices).where(eq(invoices.id, r.invoiceId)))[0].patientId).toBe(standIn);
    expect((await db().select().from(referrals).where(eq(referrals.id, referrer)))[0]).toMatchObject({ patientId: standIn, referringPatientId: standIn });

    const [original] = await db().select().from(patients).where(eq(patients.id, P));
    expect(original.firstName).toBe('Ana');
    expect((await db().select().from(patientTenants).where(eq(patientTenants.patientId, P))).map((t) => t.tenantId)).toEqual([B]);
  });
});

describe('audit log reads', () => {
  it('filters, pages and names the people and patients', async () => {
    const P = await patient([A]);
    const other = await patient([B], { firstName: 'Zed' });
    const now = Date.now();
    await db().insert(auditLogs).values([
      { id: newId(), tenantId: A, userId: adminA, userRole: 'admin', action: 'view', resource: 'patient', dataSubject: P, description: 'Opened 100% record', timestamp: new Date(now - 3000) },
      { id: newId(), tenantId: A, userId: adminA, userRole: 'admin', action: 'access_denied', resource: 'invoice', success: false, timestamp: new Date(now - 2000) },
      { id: newId(), tenantId: A, userEmail: 'ghost@x.dev', action: 'login', resource: 'system', success: false, timestamp: new Date(now - 1000) },
      { id: newId(), tenantId: B, userId: adminA, action: 'view', resource: 'patient', dataSubject: other, timestamp: new Date(now) },
    ]);

    const all = buildAuditFilter(new URLSearchParams(), A, 'Asia/Manila');
    if ('error' in all) throw new Error(all.error);
    const page = await auditLogPage(all.where, 0, 2);
    expect(page.total).toBe(3);
    expect(page.capped).toBe(false);
    expect(page.rows.map((r) => r.action)).toEqual(['login', 'access_denied']);

    const search = buildAuditFilter(new URLSearchParams({ search: '100%' }), A, 'Asia/Manila');
    if ('error' in search) throw new Error(search.error);
    const found = await auditLogPage(search.where, 0, 10);
    expect(found.total).toBe(1);
    const [shaped] = await shapeAuditRows(found.rows, A);
    expect(shaped).toMatchObject({ user: { _id: adminA, name: 'Dra. Cruz' }, patient: { _id: P, name: 'Ana Reyes' }, patientMissing: false });

    const signIns = buildAuditFilter(new URLSearchParams({ show: 'failed-sign-in' }), A, 'Asia/Manila');
    if ('error' in signIns) throw new Error(signIns.error);
    const [ghost] = await shapeAuditRows((await auditLogPage(signIns.where, 0, 10)).rows, A);
    expect(ghost.user).toMatchObject({ _id: null, email: 'ghost@x.dev', role: 'No account' });

    expect(buildAuditFilter(new URLSearchParams({ user: 'nope' }), A, 'UTC')).toEqual({ error: 'Invalid id filter' });

    const stats = await auditInsights(A, new Date(now - DAY), new Date(now + 1000), 'Asia/Manila', ['view']);
    expect(stats).toMatchObject({ failed: 2, failedSignIns: 1, aboutPatients: 1, patientsOpened: 1 });
    expect(stats.openedBy).toEqual([{ userId: adminA, patients: 1 }]);
    expect(stats.perDay.reduce((s, d) => s + d.entries, 0)).toBe(3);

    const access = await patientAccessLog(A, P);
    expect(access).toHaveLength(1);
    expect(access[0].user).toMatchObject({ id: adminA, name: 'Dra. Cruz' });
  });
});

describe('data retention', () => {
  it('flags old visits and settled invoices as archived; unsettled invoices stay', async () => {
    const P = await patient([A]);
    const old = new Date(Date.now() - 800 * DAY);
    const oldVisit = newId();
    await db().insert(visits).values([
      { id: oldVisit, tenantId: A, patientId: P, visitType: 'consultation', createdAt: old },
      { id: newId(), tenantId: A, patientId: P, visitType: 'consultation' },
    ]);
    const paid = newId();
    const open = newId();
    await db().insert(invoices).values([
      { id: paid, tenantId: A, patientId: P, invoiceNumber: 'I-1', status: 'paid', createdAt: old },
      { id: open, tenantId: A, patientId: P, invoiceNumber: 'I-2', status: 'unpaid', createdAt: old },
    ] as any);

    expect(await flaggedRetentionCounts('invoices', A, new Date(Date.now() - 730 * DAY))).toEqual({ total: 2, archived: 0, toArchive: 1 });
    const result = await applyDataRetentionPolicy(A);
    expect(result).toMatchObject({ success: true, archived: { visits: 1, invoices: 1 } });
    expect((await db().select().from(visits).where(eq(visits.id, oldVisit)))[0].archived).toBe(true);
    expect((await db().select().from(invoices).where(eq(invoices.id, open)))[0].archived).toBeNull();
    expect(await flaggedRetentionCounts('visits', A, new Date(Date.now() - 365 * DAY))).toEqual({ total: 2, archived: 1, toArchive: 0 });
  });
});
