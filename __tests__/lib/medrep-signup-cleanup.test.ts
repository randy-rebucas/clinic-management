import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ default: { info: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/data/reps', () => ({ removeUnpaidRepSignups: vi.fn() }));

import { removeUnpaidRepSignups } from '@/lib/data/reps';
import { cleanupUnpaidRepSignups } from '@/lib/automations/medrep-signup-cleanup';

// Which signups match and what goes with them: __tests__/integration/reps.int.test.ts.
describe('cleanupUnpaidRepSignups', () => {
  beforeEach(() => vi.clearAllMocks());

  it('only looks at signups older than 14 days, 200 at a time', async () => {
    vi.mocked(removeUnpaidRepSignups).mockResolvedValue({ deleted: 0, kept: 0 });
    const now = new Date('2026-11-20T00:00:00Z');
    expect(await cleanupUnpaidRepSignups(now)).toEqual({ deleted: 0, kept: 0 });
    expect(removeUnpaidRepSignups).toHaveBeenCalledWith(new Date('2026-11-06T00:00:00Z'), 200);
  });

  it('reports what was removed and kept', async () => {
    vi.mocked(removeUnpaidRepSignups).mockResolvedValue({ deleted: 1, kept: 2 });
    expect(await cleanupUnpaidRepSignups()).toEqual({ deleted: 1, kept: 2 });
  });
});
