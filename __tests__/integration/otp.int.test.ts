import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const sms = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/sms', () => ({
  getTwilioClient: () => null,
  isSMSConfigured: () => true,
  sendSMS: sms.send,
  smsSent: (r: { success?: boolean; skipped?: boolean } | null) => !!r && !!r.success && !r.skipped,
}));

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { otpChallenges } from '@/lib/db/schema';
import { claimOtpAttempt, dropOtpChallenge, spendOtpChallenge } from '@/lib/data/otp-challenges';
import { consumeOtp, MAX_OTP_ATTEMPTS, startDecoyOtp, startOtp } from '@/lib/otp';
import { resetDb } from './db';

const db = () => getDb();
const PHONE = '+639171234567';
const PATIENT = newId();
const TENANT = newId();
const message = (code: string) => `code ${code}`;
const sentCode = () => /code (\d{6})/.exec(sms.send.mock.calls.at(-1)![0].message)![1];
const rows = () => db().select().from(otpChallenges);

beforeEach(async () => {
  await resetDb();
  sms.send.mockReset().mockResolvedValue({ success: true, sid: 'SM1' });
  delete process.env.OTP_PROVIDER;
});
afterAll(closeDb);

describe('otp challenges', () => {
  it('keeps one row per scope and phone, hashed, and clears fields a new code leaves out', async () => {
    await startOtp({ scope: 'patient', phone: PHONE, patientId: PATIENT, tenantId: TENANT, purpose: 'x', message });
    const code = sentCode();
    let [row] = await rows();
    expect(row).toMatchObject({ scope: 'patient', phoneE164: PHONE, provider: 'local', patientId: PATIENT, tenantId: TENANT, purpose: 'x', attempts: 0 });
    expect(row.codeHash).toMatch(/^\$2/);
    expect(row.codeHash).not.toContain(code);

    await consumeOtp({ scope: 'patient', phone: PHONE }, code === '000000' ? '000001' : '000000');
    await startOtp({ scope: 'patient', phone: PHONE, message });
    const all = await rows();
    expect(all).toHaveLength(1);
    [row] = all;
    expect(row).toMatchObject({ patientId: null, tenantId: null, purpose: null, attempts: 0 });

    await startOtp({ scope: 'emcr', phone: PHONE, message });
    expect(await rows()).toHaveLength(2);
  });

  it('spends a right code once and returns the bound record', async () => {
    await startOtp({ scope: 'patient', phone: PHONE, patientId: PATIENT, message });
    const code = sentCode();
    expect(await consumeOtp({ scope: 'patient', patientId: PATIENT }, code)).toEqual({ ok: true, phone: PHONE, patientId: PATIENT });
    expect(await consumeOtp({ scope: 'patient', patientId: PATIENT }, code)).toEqual({ ok: false, reason: 'invalid', noChallenge: true });
    expect(await rows()).toHaveLength(0);
  });

  it('leaves patientId out when none was bound', async () => {
    await startOtp({ scope: 'emcr', phone: PHONE, message });
    expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, sentCode())).toEqual({ ok: true, phone: PHONE });
  });

  it('locks after the limit, then reports locked once and drops the row', async () => {
    await startOtp({ scope: 'emcr', phone: PHONE, message });
    const code = sentCode();
    const wrong = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < MAX_OTP_ATTEMPTS; i++) {
      expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, wrong)).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, code)).toEqual({ ok: false, reason: 'locked' });
    expect(await rows()).toHaveLength(0);
  });

  it('reports an expired code', async () => {
    await startOtp({ scope: 'emcr', phone: PHONE, message });
    await db().update(otpChallenges).set({ expiresAt: new Date(Date.now() - 60_000) });
    expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, sentCode())).toEqual({ ok: false, reason: 'expired' });
  });

  it('matches purpose and tenant only when asked, and ignores ids that cannot exist', async () => {
    await startOtp({ scope: 'public', phone: PHONE, purpose: 'booking', tenantId: TENANT, message });
    const code = sentCode();
    expect(await consumeOtp({ scope: 'public', phone: PHONE, purpose: 'registration' }, code)).toMatchObject({ noChallenge: true });
    expect(await consumeOtp({ scope: 'public', phone: PHONE, tenantId: newId() }, code)).toMatchObject({ noChallenge: true });
    expect(await consumeOtp({ scope: 'public', phone: PHONE, tenantId: 'nope' }, code)).toMatchObject({ noChallenge: true });
    expect(await consumeOtp({ scope: 'public', patientId: 'nope' }, code)).toMatchObject({ noChallenge: true });
    expect(await consumeOtp({ scope: 'public', phone: PHONE, purpose: 'booking', tenantId: TENANT }, code)).toMatchObject({ ok: true });
  });

  it('a decoy never passes and clears the bound record', async () => {
    await startOtp({ scope: 'medrep-login', phone: PHONE, patientId: PATIENT, message });
    await startDecoyOtp({ scope: 'medrep-login', phone: PHONE });
    const [row] = await rows();
    expect(row).toMatchObject({ provider: 'local', patientId: null, attempts: 0 });
    expect(await consumeOtp({ scope: 'medrep-login', phone: PHONE }, sentCode())).toEqual({ ok: false, reason: 'invalid' });
  });

  it('parallel guesses never count past the limit', async () => {
    await startOtp({ scope: 'emcr', phone: PHONE, message });
    const claims = await Promise.all(
      Array.from({ length: MAX_OTP_ATTEMPTS + 4 }, () => claimOtpAttempt({ scope: 'emcr', phone: PHONE }, MAX_OTP_ATTEMPTS))
    );
    expect(claims.filter(Boolean)).toHaveLength(MAX_OTP_ATTEMPTS);
    const [row] = await rows();
    expect(row.attempts).toBe(MAX_OTP_ATTEMPTS);
  });

  it('spend fails once another attempt has counted, and drop picks nothing when empty', async () => {
    await startOtp({ scope: 'emcr', phone: PHONE, message });
    const first = await claimOtpAttempt({ scope: 'emcr', phone: PHONE }, MAX_OTP_ATTEMPTS);
    await claimOtpAttempt({ scope: 'emcr', phone: PHONE }, MAX_OTP_ATTEMPTS);
    expect(await spendOtpChallenge(first!.id, first!.attempts)).toBe(false);
    expect(await dropOtpChallenge({ scope: 'emcr', phone: PHONE })).toEqual({ attempts: 2 });
    expect(await dropOtpChallenge({ scope: 'emcr', phone: PHONE })).toBeNull();
    expect(await db().select().from(otpChallenges).where(eq(otpChallenges.scope, 'emcr'))).toHaveLength(0);
  });
});
