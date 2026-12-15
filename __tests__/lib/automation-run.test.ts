import { describe, it, expect, vi, beforeEach } from 'vitest';
import { newId } from '@/lib/db/ids';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/users', () => ({ tenantStaffByRole: vi.fn() }));
vi.mock('@/lib/notifications', () => ({ createNotification: vi.fn() }));
vi.mock('@/lib/appointment-booking', () => ({ nextAppointmentCode: vi.fn() }));
vi.mock('@/lib/data/tenants', () => ({ listActiveTenantZones: vi.fn(), getTenantZone: vi.fn() }));
vi.mock('@/lib/settings', () => ({ preloadSettings: vi.fn() }));

import { listActiveTenantZones, getTenantZone } from '@/lib/data/tenants';
import { preloadSettings } from '@/lib/settings';
import { forEachTenant, rotate } from '@/lib/automations/shared';

const tenants = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: String(newId()), name: `Clinic ${i}`, displayName: null, timezone: null }));

describe('forEachTenant', () => {
  beforeEach(() => vi.clearAllMocks());

  it('runs every clinic and keeps going past a failure', async () => {
    vi.mocked(listActiveTenantZones).mockResolvedValue(tenants(5));
    let calls = 0;
    const results = await forEachTenant(null, async () => {
      if (calls++ === 1) throw new Error('boom');
      return 'ok';
    });
    expect(results).toHaveLength(5);
    expect(results.filter((r) => r.success)).toHaveLength(4);
  });

  it('reports clinics it had no time to start as skipped', async () => {
    vi.mocked(listActiveTenantZones).mockResolvedValue(tenants(4));
    const results = await forEachTenant(null, async () => 'ok', { budgetMs: -1 });
    expect(results.every((r) => !r.success && r.error?.startsWith('Skipped'))).toBe(true);
  });

  it('with a setting, skips only clinics that switched it off', async () => {
    const [on, off, missingKey, noRecord] = tenants(4);
    vi.mocked(listActiveTenantZones).mockResolvedValue([on, off, missingKey, noRecord]);
    vi.mocked(preloadSettings).mockResolvedValue(new Map<string, any>([
      [on.id, { automationSettings: { autoX: true } }],
      [off.id, { automationSettings: { autoX: false } }],
      [missingKey.id, { automationSettings: {} }],
    ]));
    const seen: string[] = [];
    await forEachTenant(null, async (t) => { seen.push(t.tenantId); }, { setting: 'autoX' });
    expect(preloadSettings).toHaveBeenCalledTimes(1);
    expect(seen.sort()).toEqual([on, missingKey, noRecord].map((t) => t.id).sort());
  });

  it('runs a single named clinic whatever its setting', async () => {
    const [one] = tenants(1);
    vi.mocked(getTenantZone).mockResolvedValue(one);
    const results = await forEachTenant(one.id, async () => 'ok', { setting: 'autoX' });
    expect(results).toHaveLength(1);
    expect(preloadSettings).not.toHaveBeenCalled();
  });
});

describe('rotate', () => {
  it('starts at the offset and wraps', () => {
    expect(rotate([1, 2, 3, 4], 1)).toEqual([2, 3, 4, 1]);
    expect(rotate([1, 2, 3, 4], 6)).toEqual([3, 4, 1, 2]);
  });
});

