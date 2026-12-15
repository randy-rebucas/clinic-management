import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/roles', () => ({ findTenantRoleByName: vi.fn(), createRoleWithGrants: vi.fn() }));
vi.mock('@/lib/permissions', () => ({
  DEFAULT_ROLE_PERMISSIONS: { 'medical-technologist': [{ resource: 'lab-results', actions: ['read', 'update'] }] },
}));

import { createRoleWithGrants, findTenantRoleByName } from '@/lib/data/roles';
import { findOrCreateStandardRole } from '@/lib/standard-roles';

// Database behaviour (one role per clinic and name, grants with links, races) is covered by
// __tests__/integration/roles.int.test.ts.

const TENANT = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const row = (fields: Record<string, unknown>) => ({ id: 'bbbbbbbbbbbbbbbbbbbbbbbb', tenantId: TENANT, ...fields }) as any;

describe('findOrCreateStandardRole', () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the clinic's existing role, with _id for Mongo-era callers", async () => {
    vi.mocked(findTenantRoleByName).mockResolvedValue(row({ name: 'medical-technologist' }));
    expect(await findOrCreateStandardRole(TENANT, 'medical-technologist')).toMatchObject({
      id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      _id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
    });
    expect(createRoleWithGrants).not.toHaveBeenCalled();
  });

  it('adds a missing standard role with its standard access', async () => {
    vi.mocked(findTenantRoleByName).mockResolvedValue(null);
    vi.mocked(createRoleWithGrants).mockResolvedValue({ role: row({ name: 'medical-technologist' }), created: true });

    expect(await findOrCreateStandardRole(TENANT, 'medical-technologist')).toMatchObject({ name: 'medical-technologist' });
    const access = [{ resource: 'lab-results', actions: ['read', 'update'] }];
    expect(createRoleWithGrants).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, name: 'medical-technologist', defaultPermissions: access }),
      access,
      undefined
    );
  });

  it('never invents a role that is not standard', async () => {
    vi.mocked(findTenantRoleByName).mockResolvedValue(null);
    expect(await findOrCreateStandardRole(TENANT, 'employee')).toBeNull();
    expect(createRoleWithGrants).not.toHaveBeenCalled();
  });

  it('accepts an ObjectId-like tenant from unported callers', async () => {
    vi.mocked(findTenantRoleByName).mockResolvedValue(row({ name: 'nurse' }));
    await findOrCreateStandardRole({ toString: () => TENANT }, 'nurse');
    expect(findTenantRoleByName).toHaveBeenCalledWith(TENANT, 'nurse', undefined);
  });

  it("reads and creates in the caller's transaction", async () => {
    const tx = {} as any;
    vi.mocked(findTenantRoleByName).mockResolvedValue(null);
    vi.mocked(createRoleWithGrants).mockResolvedValue({ role: row({ name: 'nurse' }), created: true });
    await findOrCreateStandardRole(TENANT, 'nurse', tx);
    expect(vi.mocked(findTenantRoleByName).mock.calls[0][2]).toBe(tx);
    expect(vi.mocked(createRoleWithGrants).mock.calls[0][2]).toBe(tx);
  });
});
