import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  idempotencyKeys,
  otpChallenges,
  patientMessages,
  patients,
  platformNonces,
  refreshTokens,
  repAppSignups,
  subscriptionOrders,
  tenants,
  webhookDeliveries,
  webhookEndpoints,
} from '@/lib/db/schema';
import { deleteExpiredRows } from '@/lib/data/expired-rows';
import { resetDb } from './db';

const db = () => getDb();
const NOW = new Date('2026-12-15T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const later = (ms: number) => new Date(NOW.getTime() + ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

beforeEach(resetDb);
afterAll(closeDb);

/** Two rows per table: `gone` past its Mongo TTL, `kept` not yet. Returns the kept ids. */
async function seed() {
  const tenantId = newId();
  await db().insert(tenants).values({ id: tenantId, name: 'Clinic', subdomain: `t${tenantId.slice(-8)}` });
  const patientId = newId();
  await db().insert(patients).values({ id: patientId, firstName: 'Ana', lastName: 'Reyes', patientCode: 'P-1', phone: '09170000000', dateOfBirth: new Date('1990-01-01T00:00:00Z'), sex: 'female' });
  const endpointId = newId();
  await db().insert(webhookEndpoints).values({ id: endpointId, tenantId, url: 'https://example.test/hook', secretEnc: 'x' });

  const kept: Record<string, string> = {};
  const pair = async <T>(name: string, insert: (id: string, expired: boolean) => Promise<T>) => {
    await insert(newId(), true);
    kept[name] = newId();
    await insert(kept[name], false);
  };

  await pair('refreshTokens', (id, old) =>
    db().insert(refreshTokens).values({ id, tokenHash: id, family: id, subjectType: 'user', subjectId: newId(), expiresAt: old ? ago(MIN) : later(DAY) })
  );
  await pair('otpChallenges', (id, old) =>
    db().insert(otpChallenges).values({ id, scope: 'patient', phoneE164: old ? '+639170000001' : '+639170000002', provider: 'local', expiresAt: old ? ago(MIN) : later(MIN) })
  );
  await pair('platformNonces', (id, old) => db().insert(platformNonces).values({ id, jti: id, purpose: 'view-as', expiresAt: old ? ago(MIN) : later(MIN) }));
  await pair('idempotencyKeys', (id, old) =>
    db().insert(idempotencyKeys).values({ id, userId: newId(), scope: 's', key: id, state: 'done', expiresAt: old ? ago(MIN) : later(HOUR) })
  );
  await pair('repAppSignups', (id, old) =>
    db()
      .insert(repAppSignups)
      .values({
        id,
        email: `${id}@rep.dev`,
        tokenHash: id,
        fields: { firstName: 'R', lastName: 'R', company: 'C' },
        phoneE164: '+639170000000',
        emailCodeHash: 'h',
        emailCodeExpiresAt: later(MIN),
        expiresAt: old ? ago(MIN) : later(HOUR),
      })
  );
  await pair('subscriptionOrders', (id, old) =>
    db()
      .insert(subscriptionOrders)
      .values({ id, orderId: id, tenantId, plan: 'professional', billingCycle: 'monthly', amount: 2500, status: 'pending', createdAt: old ? ago(3 * HOUR) : ago(HOUR) })
  );
  await pair('webhookDeliveries', (id, old) =>
    db().insert(webhookDeliveries).values({ id, tenantId, endpointId, eventId: id, event: 'patient.created', body: '{}', createdAt: old ? ago(31 * DAY) : ago(29 * DAY) })
  );
  await pair('patientMessages', (id, old) =>
    db().insert(patientMessages).values({ id, tenantId, patientId, title: 'Hi', message: 'Hello', sender: { kind: 'clinic' }, createdAt: old ? ago(366 * DAY) : ago(364 * DAY) })
  );
  // A paid order is never removed, however old.
  const paidOrder = newId();
  await db().insert(subscriptionOrders).values({ id: paidOrder, orderId: paidOrder, tenantId, plan: 'professional', billingCycle: 'monthly', amount: 2500, status: 'completed', createdAt: ago(400 * DAY) });
  return { kept, paidOrder };
}

type WithId = typeof refreshTokens | typeof otpChallenges | typeof platformNonces | typeof idempotencyKeys
  | typeof repAppSignups | typeof subscriptionOrders | typeof webhookDeliveries | typeof patientMessages;
const ids = async (table: WithId) => (await db().select({ id: table.id }).from(table as typeof refreshTokens)).map((r) => r.id).sort();

describe('deleteExpiredRows', () => {
  it('removes what Mongo TTL indexes removed, and nothing else', async () => {
    const { kept, paidOrder } = await seed();

    const counts = await deleteExpiredRows(NOW);
    expect(counts).toEqual({
      refreshTokens: 1,
      otpChallenges: 1,
      platformNonces: 1,
      idempotencyKeys: 1,
      repAppSignups: 1,
      subscriptionOrders: 1,
      webhookDeliveries: 1,
      patientMessages: 1,
    });

    expect(await ids(refreshTokens)).toEqual([kept.refreshTokens]);
    expect(await ids(otpChallenges)).toEqual([kept.otpChallenges]);
    expect(await ids(platformNonces)).toEqual([kept.platformNonces]);
    expect(await ids(idempotencyKeys)).toEqual([kept.idempotencyKeys]);
    expect(await ids(repAppSignups)).toEqual([kept.repAppSignups]);
    expect(await ids(subscriptionOrders)).toEqual([kept.subscriptionOrders, paidOrder].sort());
    expect(await ids(webhookDeliveries)).toEqual([kept.webhookDeliveries]);
    expect(await ids(patientMessages)).toEqual([kept.patientMessages]);

    // A second run finds nothing.
    expect(Object.values(await deleteExpiredRows(NOW)).every((n) => n === 0)).toBe(true);
  });
});
