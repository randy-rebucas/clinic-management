import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { smsMessages, smsPreferences, tenants } from '@/lib/db/schema';
import {
  addSmsSegments,
  clinicSmsPreferences,
  deleteOldSmsMessages,
  getSmsPreferenceRow,
  insertSmsLog,
  markSmsFailed,
  refundSmsSegments,
  reserveSmsSegments,
  smsSegmentsUsed,
  upsertSmsPreference,
} from '@/lib/data/sms';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: `${subdomain} clinic`, subdomain, email: `${subdomain}@clinic.ph` });
  return id;
}

beforeEach(resetDb);
afterAll(closeDb);

describe('monthly SMS quota', () => {
  it('creates the month, then reserves only while the total fits', async () => {
    const t = await tenant('alpha');
    expect(await reserveSmsSegments(t, '2026-12', 3, 5)).toBe(true);
    expect(await reserveSmsSegments(t, '2026-12', 2, 5)).toBe(true);
    expect(await reserveSmsSegments(t, '2026-12', 1, 5)).toBe(false);
    expect(await smsSegmentsUsed(t, '2026-12')).toBe(5);
    expect(await smsSegmentsUsed(t, '2027-01')).toBe(0);
  });

  it('lets exactly the quota through when texts race', async () => {
    const t = await tenant('alpha');
    const results = await Promise.all(Array.from({ length: 12 }, () => reserveSmsSegments(t, '2026-12', 1, 8)));
    expect(results.filter(Boolean)).toHaveLength(8);
    expect(await smsSegmentsUsed(t, '2026-12')).toBe(8);
  });

  it('counts past the limit in report mode and refunds without going below zero', async () => {
    const t = await tenant('alpha');
    await addSmsSegments(t, '2026-12', 4);
    await addSmsSegments(t, '2026-12', 4);
    expect(await smsSegmentsUsed(t, '2026-12')).toBe(8);
    await refundSmsSegments(t, '2026-12', 3);
    expect(await smsSegmentsUsed(t, '2026-12')).toBe(5);
    await refundSmsSegments(t, '2026-12', 50);
    expect(await smsSegmentsUsed(t, '2026-12')).toBe(0);
  });
});

describe('opt-outs and consent', () => {
  it('keeps one row per number per clinic and one every-clinic row, changing only what is given', async () => {
    const a = await tenant('alpha');
    const b = await tenant('beta');
    const phone = '+639171234567';
    await upsertSmsPreference({ phone, tenantId: a, promoOptIn: true, source: 'booking' });
    await upsertSmsPreference({ phone, tenantId: a, optedOut: true, source: 'staff' });
    await upsertSmsPreference({ phone, tenantId: null, optedOut: true, source: 'reply' });
    await upsertSmsPreference({ phone, tenantId: null, optedOut: false, source: 'app' });
    await upsertSmsPreference({ phone: '+639170000000', tenantId: null, optedOut: true, source: 'reply' });

    expect(await db().select().from(smsPreferences)).toHaveLength(3);
    expect(await getSmsPreferenceRow(phone, a)).toEqual({ optedOut: true, promoOptIn: true });
    expect(await getSmsPreferenceRow(phone, null)).toEqual({ optedOut: false, promoOptIn: false });
    expect(await getSmsPreferenceRow(phone, b)).toBeNull();

    // Clinic b sees only every-clinic opt-outs; clinic a also its own rows.
    expect((await clinicSmsPreferences(b)).map((p) => p.phoneE164)).toEqual(['+639170000000']);
    expect((await clinicSmsPreferences(a)).map((p) => p.phoneE164).sort()).toEqual(['+639170000000', phone]);
  });
});

describe('send log', () => {
  it('logs a text and records a failure callback on it', async () => {
    const t = await tenant('alpha');
    const id = newId();
    await insertSmsLog({ id, tenantId: t, patientId: 'not-an-id', template: 'reminder', category: 'transactional', phoneMasked: '+63******4567', segments: 2, sid: 'SM1', status: 'sent' });
    await markSmsFailed(id, 'undelivered', '30008');
    const [row] = await db().select().from(smsMessages);
    expect(row).toMatchObject({ id, tenantId: t, patientId: null, segments: 2, status: 'undelivered', errorCode: '30008' });
  });

  it('drops log rows older than the cutoff', async () => {
    const t = await tenant('alpha');
    const base = { tenantId: t, template: 'reminder', category: 'transactional' as const, phoneMasked: '+63******4567', segments: 1, status: 'sent' as const };
    await insertSmsLog({ ...base, sid: 'OLD', createdAt: new Date(Date.now() - 61 * 86_400_000) });
    await insertSmsLog({ ...base, sid: 'NEW' });
    expect(await deleteOldSmsMessages(new Date(Date.now() - 60 * 86_400_000))).toBe(1);
    expect((await db().select().from(smsMessages)).map((r) => r.sid)).toEqual(['NEW']);
  });
});
