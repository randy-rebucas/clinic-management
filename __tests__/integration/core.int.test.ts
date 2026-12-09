import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { nextSequence } from '@/lib/db/counters';
import { inTenant, MissingTenantError, patientInTenant } from '@/lib/db/scope';
import { patients, patientTenants, roles, tenants, users } from '@/lib/db/schema';
import { findActiveTenantBySubdomain, findTenantSubdomain } from '@/lib/data/tenants';
import { serialize } from '@/lib/db/serialize';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string, extra: Partial<typeof tenants.$inferInsert> = {}) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain, ...extra });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('nextSequence', () => {
  it('seeds once, then increments', async () => {
    const t = await tenant('seq-clinic');
    expect(await nextSequence(t, 'invoice', async () => 41)).toBe(42);
    expect(await nextSequence(t, 'invoice', async () => 999)).toBe(43); // seed ignored once the counter exists
  });

  it('keeps tenant-less and per-tenant sequences apart', async () => {
    const t = await tenant('seq-a');
    expect(await nextSequence(null, 'global')).toBe(1);
    expect(await nextSequence(t, 'global')).toBe(1);
    expect(await nextSequence(null, 'global')).toBe(2);
  });

  it('never hands out the same number to concurrent callers', async () => {
    const t = await tenant('seq-race');
    const got = await Promise.all(Array.from({ length: 40 }, () => nextSequence(t, 'race')));
    expect(new Set(got).size).toBe(40);
    expect(Math.max(...got)).toBe(40);
  });
});

describe('tenant lookups', () => {
  it('finds active clinics by subdomain with the Mongo-era shape', async () => {
    const expires = new Date('2027-01-01T00:00:00Z');
    const id = await tenant('kidz', {
      displayName: 'Kidz',
      settings: { timezone: 'Asia/Manila' },
      subscriptionPlan: 'professional',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: expires,
    });
    expect(await findActiveTenantBySubdomain('kidz')).toEqual({
      _id: id,
      name: 'kidz',
      subdomain: 'kidz',
      displayName: 'Kidz',
      status: 'active',
      settings: { timezone: 'Asia/Manila' },
      subscription: { plan: 'professional', status: 'active', expiresAt: expires },
    });
  });

  it('omits subscription when the clinic never had one, and ignores inactive clinics', async () => {
    await tenant('plain', { subscriptionStatus: null, subscriptionBillingCycle: null });
    await tenant('gone', { status: 'suspended' });
    const plain = await findActiveTenantBySubdomain('plain');
    expect(plain?.subscription).toBeUndefined();
    expect(plain?.displayName).toBeUndefined();
    expect(await findActiveTenantBySubdomain('gone')).toBeNull();
    expect(await findActiveTenantBySubdomain('nope')).toBeNull();
  });

  it('resolves a subdomain by id', async () => {
    const id = await tenant('by-id');
    expect(await findTenantSubdomain(id)).toBe('by-id');
    expect(await findTenantSubdomain(newId())).toBeNull();
  });
});

describe('tenant scoping', () => {
  it('inTenant never returns another clinic\'s rows, and refuses a missing tenant', async () => {
    const a = await tenant('scope-a');
    const b = await tenant('scope-b');
    const role = newId();
    await db().insert(roles).values({ id: role, name: 'admin', displayName: 'Admin', tenantId: a } as any);
    await db().insert(users).values([
      { name: 'Ann', email: 'ann@x.dev', password: 'x', tenantId: a, roleId: role },
      { name: 'Bob', email: 'bob@x.dev', password: 'x', tenantId: b, roleId: role },
    ]);
    const rows = await db().select({ email: users.email }).from(users).where(inTenant(users.tenantId, a));
    expect(rows.map((r) => r.email)).toEqual(['ann@x.dev']);
    expect(() => inTenant(users.tenantId, null)).toThrow(MissingTenantError);
  });

  it('patientInTenant follows patient_tenants (a patient shared by two clinics shows in both)', async () => {
    const a = await tenant('pa');
    const b = await tenant('pb');
    const shared = newId();
    const onlyB = newId();
    const base = { firstName: 'P', lastName: 'Q', dateOfBirth: new Date('1990-01-01'), sex: 'female', phone: '0917' } as const;
    await db().insert(patients).values([
      { ...base, id: shared, patientCode: 'P-1' } as any,
      { ...base, id: onlyB, patientCode: 'P-2' } as any,
    ]);
    await db().insert(patientTenants).values([
      { patientId: shared, tenantId: a, position: 0 },
      { patientId: shared, tenantId: b, position: 1 },
      { patientId: onlyB, tenantId: b, position: 0 },
    ] as any);
    const inA = await db().select({ id: patients.id }).from(patients).where(patientInTenant(a));
    const inB = await db().select({ id: patients.id }).from(patients).where(patientInTenant(b));
    expect(inA.map((r) => r.id)).toEqual([shared]);
    expect(inB.map((r) => r.id).sort()).toEqual([shared, onlyB].sort());
  });
});

describe('serialize', () => {
  it('exposes the primary key as _id, as Mongoose lean() did', () => {
    expect(serialize({ id: 'abc', name: 'x' })).toEqual({ _id: 'abc', name: 'x' });
  });
});
