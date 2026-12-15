import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { memberships, membershipTransactions, patients, patientTenants, prescriptions, roles, tenants, users, visits } from '@/lib/db/schema';
import {
  patientClinicRows,
  patientCodes,
  patientMembershipCards,
  patientProfile,
  recentVisitEvents,
  recentVisitProviders,
  setPatientPhoto,
  updatePatientSelf,
} from '@/lib/data/patient-app-account';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(extra: Partial<typeof tenants.$inferInsert> = {}) {
  const id = newId();
  await db().insert(tenants).values({ id, name: `Clinic ${id.slice(-4)}`, subdomain: `t${id.slice(-8)}`, ...extra });
  return id;
}

async function patient(tenantIds: string[], extra: Partial<typeof patients.$inferInsert> = {}) {
  const id = newId();
  await db()
    .insert(patients)
    .values({ id, firstName: 'Ana', lastName: 'Reyes', phone: '09170000000', dateOfBirth: new Date('1990-01-01T00:00:00Z'), sex: 'female', ...extra });
  if (tenantIds.length) await db().insert(patientTenants).values(tenantIds.map((tenantId, position) => ({ patientId: id, tenantId, position })));
  return id;
}

async function doctorUser(tenantId: string) {
  const roleId = newId();
  await db().insert(roles).values({ id: roleId, name: 'doctor', displayName: 'Doctor', tenantId });
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId, name: 'Dr. Cruz', email: `${id}@x.dev`, password: 'x' });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('profile', () => {
  it('reads the record with password and picture flags, the picture only when asked', async () => {
    const t = await tenant();
    const id = await patient([t], { password: 'hash', profileImage: 'data:image/jpeg;base64,AAAA', contactsEmail: 'a@b.c' });
    const plain = await patientProfile(id, false);
    expect(plain).toMatchObject({ active: true, tenantIds: [t], hasPassword: true, hasProfileImage: true });
    expect(plain).not.toHaveProperty('profileImage');
    expect(plain!.doc).not.toHaveProperty('password');
    expect(plain!.doc.contacts).toEqual({ email: 'a@b.c' });
    expect((await patientProfile(id, true))!.profileImage).toBe('data:image/jpeg;base64,AAAA');

    const bare = await patient([t], { password: '' });
    expect(await patientProfile(bare, true)).toMatchObject({ hasPassword: false, hasProfileImage: false, profileImage: null });
    expect(await patientProfile(newId(), false)).toBeNull();
  });

  it('updates only the given fields, merging the emergency contact', async () => {
    const id = await patient([], { addressCity: 'Cebu', addressStreet: 'Old St', emergencyContact: { name: 'Ben', phone: '0917' } });
    const doc = await updatePatientSelf(id, { address: { street: 'New St' }, emergencyContact: { relationship: 'brother' }, contacts: { address: 'Here' } });
    expect(doc!.address).toEqual({ street: 'New St', city: 'Cebu' });
    expect(doc!.emergencyContact).toEqual({ name: 'Ben', phone: '0917', relationship: 'brother' });
    expect(doc!.contacts).toEqual({ address: 'Here' });
    expect(await updatePatientSelf(newId(), { address: { city: 'x' } })).toBeNull();
  });

  it('sets and removes the picture on active records only', async () => {
    const id = await patient([]);
    expect(await setPatientPhoto(id, 'data:image/png;base64,BB')).toBe(true);
    expect((await db().select().from(patients).where(eq(patients.id, id)))[0].profileImage).toBe('data:image/png;base64,BB');
    expect(await setPatientPhoto(id, null)).toBe(true);
    expect((await db().select().from(patients).where(eq(patients.id, id)))[0].profileImage).toBeNull();
    const inactive = await patient([], { active: false });
    expect(await setPatientPhoto(inactive, 'data:x')).toBe(false);
  });
});

describe('clinics and memberships', () => {
  it('lists open clinics with the last non-draft visit and the patient codes', async () => {
    const a = await tenant({ displayName: 'Alpha', settings: { logo: 'logo.png' } as any, phone: '123' });
    const b = await tenant();
    const closed = await tenant({ status: 'inactive' });
    const p = await patient([a, b, closed], { patientCode: 'P-1' });
    await db().insert(visits).values([
      { id: newId(), tenantId: a, patientId: p, visitCode: 'V1', date: new Date('2026-01-01T00:00:00Z'), status: 'closed' },
      { id: newId(), tenantId: a, patientId: p, visitCode: 'V2', date: new Date('2026-03-01T00:00:00Z'), status: 'draft' },
      { id: newId(), tenantId: a, patientId: p, visitCode: 'V3', date: new Date('2026-02-01T00:00:00Z'), status: 'open' },
    ]);
    const rows = await patientClinicRows([p], [a, b, closed]);
    expect(rows.map((r) => r.tenantId).sort()).toEqual([a, b].sort());
    const alpha = rows.find((r) => r.tenantId === a)!;
    expect(alpha).toMatchObject({ name: 'Alpha', logo: 'logo.png', phone: '123' });
    expect(alpha.lastVisitAt!.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(rows.find((r) => r.tenantId === b)!.lastVisitAt).toBeNull();
    expect((await patientCodes([p])).get(p)).toBe('P-1');
  });

  it('gives each membership at an open clinic with its last transactions, oldest first', async () => {
    const a = await tenant({ displayName: 'Alpha' });
    const closed = await tenant({ status: 'inactive' });
    const other = await tenant();
    const p = await patient([a, closed, other]);
    const m = newId();
    await db().insert(memberships).values([
      { id: m, tenantId: a, patientId: p, membershipNumber: 'MEM-1', tier: 'gold', points: 5, discountPercentage: 15, benefits: ['points_earn'] },
      { id: newId(), tenantId: closed, patientId: p, membershipNumber: 'MEM-2' },
      { id: newId(), tenantId: other, patientId: p, membershipNumber: 'MEM-3' },
    ]);
    await db().insert(membershipTransactions).values(
      [1, 2, 3, 4].map((n) => ({ id: newId(), membershipId: m, position: n - 1, type: 'earn' as const, points: n, description: `t${n}` }))
    );
    const cards = await patientMembershipCards([p], [a, closed], 3);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ _id: m, tenantId: a, clinicName: 'Alpha', tier: 'gold', discountPercentage: 15, benefits: ['points_earn'] });
    expect(cards[0].transactions.map((t) => t.description)).toEqual(['t2', 't3', 't4']);
    expect(await patientMembershipCards([p], [], 3)).toEqual([]);
  });
});

describe('self-serve QR last visit', () => {
  it('reads recent visits and prescriptions (not cancelled), per clinic, and the clinic doctors', async () => {
    const a = await tenant();
    const b = await tenant();
    const doc = await doctorUser(a);
    const doc2 = await doctorUser(b);
    const p = await patient([a, b]);
    await db().insert(visits).values([
      { id: newId(), tenantId: a, patientId: p, visitCode: 'V1', providerId: doc, date: new Date('2026-01-05T00:00:00Z'), status: 'closed' },
      { id: newId(), tenantId: a, patientId: p, visitCode: 'V2', providerId: doc, date: new Date('2026-01-06T00:00:00Z'), status: 'cancelled' },
      { id: newId(), tenantId: b, patientId: p, visitCode: 'V3', providerId: doc2, date: new Date('2026-01-07T00:00:00Z'), status: 'open' },
    ]);
    await db().insert(prescriptions).values({ id: newId(), tenantId: a, patientId: p, prescriptionCode: 'RX1', prescribedById: doc, issuedAt: new Date('2026-01-08T00:00:00Z') });

    const atA = await recentVisitEvents(p, a, 3);
    expect(atA.map((e) => [e.date.toISOString().slice(0, 10), e.providerId])).toEqual([
      ['2026-01-05', doc],
      ['2026-01-08', doc],
    ]);
    expect(await recentVisitEvents(p, undefined, 3)).toHaveLength(3);
    expect(await recentVisitProviders([a], new Date('2025-01-01T00:00:00Z'))).toEqual([doc]);
    expect((await recentVisitProviders([a, b], new Date('2025-01-01T00:00:00Z'))).sort()).toEqual([doc, doc2].sort());
    expect(await recentVisitProviders([a], new Date('2027-01-01T00:00:00Z'))).toEqual([]);
  });
});
