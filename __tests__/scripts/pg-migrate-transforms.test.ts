import { describe, expect, it } from 'vitest';
import { ObjectId } from 'bson';
import { getTableName } from 'drizzle-orm';
import { transforms } from '../../scripts/pg-migrate/transforms';

const transform = (collection: string) => transforms.find((t) => t.collection === collection)!;

describe('users transform', () => {
  const status = (doc: Record<string, unknown>) => transform('users').map({ _id: new ObjectId(), ...doc })[0][1].status;

  it('keeps an account switched off with the old isActive flag closed', () => {
    expect(status({ status: 'active', isActive: false })).toBe('inactive');
    expect(status({ isActive: false })).toBe('inactive');
    expect(status({ status: 'suspended', isActive: false })).toBe('suspended');
  });

  it('leaves other accounts as they are', () => {
    expect(status({ status: 'active', isActive: true })).toBe('active');
    expect(status({ status: 'inactive', isActive: true })).toBe('inactive');
    expect(status({})).toBe('active');
  });
});

describe('rep visits transform', () => {
  it('leaves out products deleted since the visit', async () => {
    const t = transform('medicalrepresentativevisits');
    const kept = new ObjectId();
    const deleted = new ObjectId();
    await t.prepare!({ collection: () => ({ find: () => ({ toArray: async () => [{ _id: kept }] }) }) } as never);
    const links = t
      .map({ _id: new ObjectId(), productIds: [deleted, kept] })
      .filter(([table]) => getTableName(table) === 'medical_representative_visit_products')
      .map(([, row]) => row.productId);
    expect(links).toEqual([String(kept)]);
  });
});
