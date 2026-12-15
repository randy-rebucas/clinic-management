import { describe, it, expect } from 'vitest';
import { currentOrderId } from '@/lib/subscription-order';

describe('currentOrderId', () => {
  it('reads lastOrderId, falling back to the older paypalOrderId', () => {
    expect(currentOrderId({ lastOrderId: 'pm_new', paypalOrderId: 'pm_old' })).toBe('pm_new');
    expect(currentOrderId({ paypalOrderId: 'pm_old' })).toBe('pm_old');
    expect(currentOrderId(undefined)).toBeUndefined();
  });
});
