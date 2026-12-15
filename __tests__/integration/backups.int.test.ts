import { gunzipSync } from 'zlib';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';

const session = vi.hoisted(() => ({ tenantId: '', userId: '', admin: true }));
vi.mock('@/app/lib/auth-helpers', () => ({
  isAdmin: () => session.admin,
  refuseAccess: () => new Response(null, { status: 403 }),
}));
vi.mock('@/lib/audit', () => ({ createAuditLog: vi.fn(async () => {}) }));
vi.mock('@/lib/api/tenant-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tenant-session')>()),
  requireTenantSession: vi.fn(async () => ({
    session: { userId: session.userId, email: 'admin@clinic.ph', role: 'admin' },
    tenantId: session.tenantId,
  })),
}));

import { NextRequest } from 'next/server';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  apiKeys,
  invoiceItems,
  invoices,
  medicalRepresentatives,
  patientNotes,
  patientTenants,
  patients,
  repTenants,
  roles,
  specializations,
  tenants,
  users,
} from '@/lib/db/schema';
import {
  BackupTooLargeError,
  CHILD_TABLES,
  NOT_BACKED_UP,
  SHARED_TABLES,
  SKIPPED_TENANT_TABLES,
  snapshotClinic,
} from '@/lib/data/backups';
import { anyClinicExists, wipeAllTables } from '@/lib/data/install-reset';
import { MAX_BACKUPS_PER_CLINIC } from '@/lib/backups';
import { createAuditLog } from '@/lib/audit';
import { GET as LIST, POST as CREATE } from '@/app/api/backups/route';
import { DELETE } from '@/app/api/backups/[id]/route';
import { GET as DOWNLOAD } from '@/app/api/backups/[id]/download/route';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: `${subdomain} clinic`, subdomain, email: `${subdomain}@clinic.ph` });
  return id;
}

async function admin(tenantId: string, name = 'Dra. Admin') {
  let [role] = await db().select().from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, 'admin')));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: 'admin', displayName: 'Admin', tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name, email: `${id}@x.dev`, password: 'hashed-secret', totpSecret: 'TOTP' });
  return id;
}

async function patient(clinics: string[]) {
  const id = newId();
  await db().insert(patients).values({
    id,
    firstName: 'Ana',
    lastName: 'Reyes',
    dateOfBirth: new Date('1990-05-01T00:00:00Z'),
    sex: 'female',
    phone: '09171234567',
    password: 'patient-hash',
    otp: '123456',
  });
  await db().insert(patientTenants).values(clinics.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function note(tenantId: string, patientId: string, authorUserId: string, content: string) {
  await db().insert(patientNotes).values({ id: newId(), tenantId, patientId, authorUserId, authorName: 'A', authorRole: 'admin', content });
}

async function invoice(tenantId: string, patientId: string) {
  const id = newId();
  await db().insert(invoices).values({ id, tenantId, patientId, invoiceNumber: `INV-${id.slice(-4)}`, total: 500 });
  await db().insert(invoiceItems).values({ id: newId(), invoiceId: id, position: 0, description: 'Consult', unitPrice: 500, total: 500 });
  return id;
}

async function rep(clinics: string[]) {
  const id = newId();
  await db().insert(medicalRepresentatives).values({
    id,
    firstName: 'Rico',
    lastName: 'Santos',
    email: `${id}@pharma.ph`,
    phone: '09170000000',
    company: 'Pharma Co',
    activationTokenHash: 'rep-token-hash',
    paymentReference: 'pay-ref',
  });
  await db().insert(repTenants).values(clinics.map((tenantId) => ({ repId: id, tenantId })));
  return id;
}

let A: string;
let B: string;
let adminA: string;

beforeEach(async () => {
  await resetDb();
  vi.mocked(createAuditLog).mockClear();
  A = await tenant('alpha');
  B = await tenant('beta');
  adminA = await admin(A);
  Object.assign(session, { tenantId: A, userId: adminA, admin: true });
});
afterAll(closeDb);

describe('snapshot rules', () => {
  it('says, for every table, whether and how it is backed up', async () => {
    const rows = (await db().execute(sql`
      select t.tablename,
        exists (select 1 from information_schema.columns c where c.table_schema = 'public' and c.table_name = t.tablename and c.column_name = 'tenant_id') as tenant
      from pg_tables t where t.schemaname = 'public'`)) as unknown as Array<{ tablename: string; tenant: boolean }>;
    const known = new Set<string>([...Object.keys(CHILD_TABLES), ...SHARED_TABLES, ...NOT_BACKED_UP, ...SKIPPED_TENANT_TABLES]);
    const unclassified = rows.filter((r) => !r.tenant && !known.has(r.tablename)).map((r) => r.tablename);
    expect(unclassified).toEqual([]);
    // Every child's parent is a tenant table.
    const tenantTables = new Set(rows.filter((r) => r.tenant).map((r) => r.tablename));
    for (const [child, [, parent]] of Object.entries(CHILD_TABLES)) expect([child, tenantTables.has(parent)]).toEqual([child, true]);
  });
});

describe('snapshotClinic', () => {
  it('holds this clinic’s rows only, through children and link tables, without credentials', async () => {
    const shared = await patient([A, B]);
    const onlyB = await patient([B]);
    const adminB = await admin(B);
    await note(A, shared, adminA, 'A note');
    await note(B, shared, adminB, 'B note');
    const invA = await invoice(A, shared);
    await invoice(B, onlyB);
    const repShared = await rep([A, B]);
    await db().insert(apiKeys).values({ id: newId(), tenantId: A, name: 'k', keyId: 'abcdefabcdef', secretHash: 'deadbeef', preview: 'mcs_…', scopes: ['patients:read'] });

    const snap = await snapshotClinic(A, 10 * 1024 * 1024);
    const ids = (table: string) => (snap.data[table] ?? []).map((r: any) => r.id);

    expect(ids('tenants')).toEqual([A]);
    expect(ids('users')).toEqual([adminA]);
    expect(ids('patients')).toEqual([shared]);
    expect((snap.data.patient_notes as any[]).map((n) => n.content)).toEqual(['A note']);
    expect(ids('invoices')).toEqual([invA]);
    expect((snap.data.invoice_items as any[]).map((i) => i.invoice_id)).toEqual([invA]);
    expect((snap.data.patient_tenants as any[]).map((l) => l.tenant_id)).toEqual([A]);
    expect(ids('roles')).toHaveLength(1);

    const user = snap.data.users[0] as Record<string, unknown>;
    expect(user).not.toHaveProperty('password');
    expect(user).not.toHaveProperty('totp_secret');
    expect(user.name).toBe('Dra. Admin');
    const pat = snap.data.patients[0] as Record<string, unknown>;
    expect(pat).not.toHaveProperty('password');
    expect(pat).not.toHaveProperty('otp');
    expect(pat.first_name).toBe('Ana');
    expect(snap.data.api_keys[0]).not.toHaveProperty('secret_hash');

    const r = snap.data.medical_representatives[0] as Record<string, unknown>;
    expect(r.id).toBe(repShared);
    expect(r).toMatchObject({ first_name: 'Rico', company: 'Pharma Co' });
    expect(r).not.toHaveProperty('activation_token_hash');
    expect(r).not.toHaveProperty('payment_reference');

    expect(snap.counts.users).toBe(1);
    expect(snap.totalDocuments).toBe(Object.values(snap.counts).reduce((s, n) => s + n, 0));
    expect(snap.sizeBytes).toBeGreaterThan(0);
    expect(JSON.stringify(snap.data)).not.toContain(B);
  });

  it('stops past the size cap', async () => {
    await expect(snapshotClinic(A, 100)).rejects.toBeInstanceOf(BackupTooLargeError);
  });
});

describe('backup routes', () => {
  const post = () => CREATE(new NextRequest('http://localhost/api/backups', { method: 'POST', body: JSON.stringify({ label: ' Before audit ' }) }));
  const params = (id: string) => ({ params: Promise.resolve({ id }) });

  it('makes, lists, downloads and deletes a backup within the clinic', async () => {
    await patient([A]);
    const made = await post();
    expect(made.status).toBe(201);
    const { data } = await made.json();
    expect(vi.mocked(createAuditLog).mock.calls[0][0]).toMatchObject({ action: 'backup', resourceId: data._id });

    const list = await (await LIST(new NextRequest('http://localhost/api/backups'))).json();
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({
      _id: data._id,
      label: 'Before audit',
      status: 'completed',
      createdBy: { _id: adminA, name: 'Dra. Admin' },
      totalDocuments: data.totalDocuments,
    });
    expect(list.data[0].collections).toContain('patients');
    expect(list.summary).toMatchObject({ total: 1, storedBytes: data.sizeBytes, last: { sizeBytes: data.sizeBytes } });

    const file = await DOWNLOAD(new NextRequest('http://localhost/x'), params(data._id));
    expect(file.status).toBe(200);
    const json = JSON.parse(gunzipSync(Buffer.from(await file.arrayBuffer())).toString('utf8'));
    expect(json).toMatchObject({ id: data._id, label: 'Before audit', version: '3.0' });
    expect(json.data.tenants[0].id).toBe(A);

    // another clinic sees nothing
    const adminB = await admin(B);
    Object.assign(session, { tenantId: B, userId: adminB });
    expect((await DOWNLOAD(new NextRequest('http://localhost/x'), params(data._id))).status).toBe(404);
    expect((await DELETE(new NextRequest('http://localhost/x', { method: 'DELETE' }), params(data._id))).status).toBe(404);

    Object.assign(session, { tenantId: A, userId: adminA });
    expect((await DELETE(new NextRequest('http://localhost/x', { method: 'DELETE' }), params(data._id))).status).toBe(200);
    expect((await (await LIST(new NextRequest('http://localhost/api/backups'))).json()).data).toHaveLength(0);
  });

  it('refuses a new backup at the limit, and non-administrators', async () => {
    for (let i = 0; i < MAX_BACKUPS_PER_CLINIC; i++) expect((await post()).status).toBe(201);
    expect((await post()).status).toBe(409);
    session.admin = false;
    expect((await LIST(new NextRequest('http://localhost/api/backups'))).status).toBe(403);
  });
});

describe('install reset', () => {
  it('empties every table but the specialty list and platform settings', async () => {
    await db().insert(specializations).values({ id: newId(), name: 'Pediatrics' });
    expect(await anyClinicExists()).toBe(true);
    const results = await wipeAllTables();
    expect(results).toMatchObject({ tenants: 2, users: 1 });
    expect(await anyClinicExists()).toBe(false);
    expect(await db().select().from(specializations)).toHaveLength(1);
    expect(await db().select().from(users).where(isNull(users.tenantId))).toHaveLength(0);
  });
});
