import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

/** In-memory stand-in for the Postgres storage, with the same matching rules. */
const store = vi.hoisted(() => ({ rows: [] as any[], seq: 0 }));

vi.mock('@/lib/data/otp-challenges', () => {
  const matches = (row: any, sel: any) =>
    row.scope === sel.scope &&
    ('patientId' in sel
      ? row.patientId === sel.patientId
      : row.phoneE164 === sel.phone && (!sel.purpose || row.purpose === sel.purpose) && (!sel.tenantId || row.tenantId === sel.tenantId));
  const newest = (rows: any[]) => rows.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return {
    saveOtpChallenge: vi.fn(async (input: any) => {
      let row = store.rows.find((r) => r.scope === input.scope && r.phoneE164 === input.phone);
      if (!row) {
        row = { id: `c${store.rows.length}`, scope: input.scope, phoneE164: input.phone };
        store.rows.push(row);
      }
      const { scope: _s, phone: _p, ...rest } = input;
      Object.assign(row, rest, { attempts: 0, updatedAt: ++store.seq });
    }),
    claimOtpAttempt: vi.fn(async (sel: any, max: number) => {
      const row = newest(store.rows.filter((r) => matches(r, sel) && r.expiresAt > new Date() && r.attempts < max));
      if (!row) return null;
      row.attempts += 1;
      return { ...row };
    }),
    dropOtpChallenge: vi.fn(async (sel: any) => {
      const row = newest(store.rows.filter((r) => matches(r, sel)));
      if (!row) return null;
      store.rows.splice(store.rows.indexOf(row), 1);
      return { attempts: row.attempts };
    }),
    spendOtpChallenge: vi.fn(async (id: string, attempts: number) => {
      const index = store.rows.findIndex((r) => r.id === id && r.attempts === attempts);
      if (index < 0) return false;
      store.rows.splice(index, 1);
      return true;
    }),
  };
});

const twilio = vi.hoisted(() => ({ start: vi.fn(), check: vi.fn() }));
const sms = vi.hoisted(() => ({ send: vi.fn(), configured: vi.fn() }));
vi.mock('@/lib/sms', () => ({
  getTwilioClient: () => ({
    verify: { v2: { services: () => ({ verifications: { create: twilio.start }, verificationChecks: { create: twilio.check } }) } },
  }),
  isSMSConfigured: sms.configured,
  sendSMS: sms.send,
  smsSent: (r: any) => !!r && r.success && !r.skipped,
}));

import { consumeOtp, MAX_OTP_ATTEMPTS, otpAvailable, startOtp } from '@/lib/otp';

const PHONE = '+639171234567';
const message = (code: string) => `code ${code}`;
const sentCode = () => /code (\d{6})/.exec(sms.send.mock.calls.at(-1)![0].message)![1];

describe('lib/otp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.rows.length = 0;
    delete process.env.OTP_PROVIDER;
    process.env.TWILIO_VERIFY_SERVICE_SID = 'VA123';
    sms.send.mockResolvedValue({ success: true, sid: 'SM1' });
  });
  afterEach(() => {
    delete process.env.TWILIO_VERIFY_SERVICE_SID;
    vi.unstubAllEnvs();
  });

  describe('local provider', () => {
    it('stores only a hash, and a right code is spent once', async () => {
      expect(await startOtp({ scope: 'patient', phone: PHONE, patientId: '507f1f77bcf86cd799439011', message })).toBe(true);
      const code = sentCode();
      expect(store.rows[0].codeHash).toBeTruthy();
      expect(store.rows[0].codeHash).not.toContain(code);

      const first = await consumeOtp({ scope: 'patient', phone: PHONE }, code);
      expect(first).toMatchObject({ ok: true, phone: PHONE });
      expect(await consumeOtp({ scope: 'patient', phone: PHONE }, code)).toEqual({ ok: false, reason: 'invalid', noChallenge: true });
    });

    it('a new code replaces the old one and clears the old record binding', async () => {
      await startOtp({ scope: 'patient', phone: PHONE, patientId: '507f1f77bcf86cd799439011', message });
      await startOtp({ scope: 'patient', phone: PHONE, message });
      expect(store.rows).toHaveLength(1);
      expect(store.rows[0].patientId).toBeNull();
    });

    it('locks after the maximum attempts, even for the right code', async () => {
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      const code = sentCode();
      const wrong = code === '000000' ? '000001' : '000000';
      for (let i = 0; i < MAX_OTP_ATTEMPTS; i++) {
        expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, wrong)).toEqual({ ok: false, reason: 'invalid' });
      }
      expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, code)).toEqual({ ok: false, reason: 'locked' });
    });

    it('reports an expired code', async () => {
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      store.rows[0].expiresAt = new Date(Date.now() - 1000);
      expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, sentCode())).toEqual({ ok: false, reason: 'expired' });
    });

    it('keeps scopes and public purposes apart', async () => {
      await startOtp({ scope: 'public', phone: PHONE, purpose: 'booking', tenantId: '507f1f77bcf86cd799439055', message });
      const code = sentCode();
      expect(await consumeOtp({ scope: 'patient', phone: PHONE }, code)).toMatchObject({ ok: false, noChallenge: true });
      expect(await consumeOtp({ scope: 'public', phone: PHONE, purpose: 'registration' }, code)).toMatchObject({ ok: false, noChallenge: true });
      expect(await consumeOtp({ scope: 'public', phone: PHONE, purpose: 'booking', tenantId: '507f1f77bcf86cd799439055' }, code)).toMatchObject({ ok: true });
    });

    it('does not count or look up a malformed code', async () => {
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, '12ab')).toEqual({ ok: false, reason: 'invalid' });
      expect(store.rows[0].attempts).toBe(0);
    });

    it('reports a failed send, and treats a skipped send as sent only outside production', async () => {
      sms.send.mockResolvedValue({ success: false, error: 'down' });
      expect(await startOtp({ scope: 'emcr', phone: PHONE, message })).toBe(false);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      sms.send.mockResolvedValue({ success: true, skipped: true });
      expect(await startOtp({ scope: 'emcr', phone: PHONE, message })).toBe(true);
      expect(warn).toHaveBeenCalled();

      warn.mockClear();
      vi.stubEnv('NODE_ENV', 'production');
      process.env.OTP_PROVIDER = 'local';
      expect(await startOtp({ scope: 'emcr', phone: PHONE, message })).toBe(false);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe('verify provider', () => {
    beforeEach(() => {
      process.env.OTP_PROVIDER = 'verify';
      twilio.start.mockResolvedValue({ status: 'pending' });
    });

    it('sends through Verify and keeps no code of its own', async () => {
      expect(await startOtp({ scope: 'emcr', phone: PHONE, message })).toBe(true);
      expect(twilio.start).toHaveBeenCalledWith({ to: PHONE, channel: 'sms' });
      expect(sms.send).not.toHaveBeenCalled();
      expect(store.rows[0].codeHash).toBeNull();
    });

    it('reports a failed start', async () => {
      twilio.start.mockRejectedValue(Object.assign(new Error('blocked'), { status: 429, code: 60203 }));
      expect(await startOtp({ scope: 'emcr', phone: PHONE, message })).toBe(false);
    });

    it('approved spends the challenge; pending is a wrong code and leaves it', async () => {
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      twilio.check.mockResolvedValueOnce({ status: 'pending' });
      expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, '123456')).toEqual({ ok: false, reason: 'invalid' });
      expect(store.rows).toHaveLength(1);

      twilio.check.mockResolvedValueOnce({ status: 'approved' });
      expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, '123456')).toMatchObject({ ok: true });
      expect(store.rows).toHaveLength(0);
    });

    it('treats 404 as expired and 60202 as locked, and drops the challenge', async () => {
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      twilio.check.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 404, code: 20404 }));
      expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, '123456')).toEqual({ ok: false, reason: 'expired' });
      expect(store.rows).toHaveLength(0);

      await startOtp({ scope: 'emcr', phone: PHONE, message });
      twilio.check.mockRejectedValueOnce(Object.assign(new Error('max'), { status: 429, code: 60202 }));
      expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, '123456')).toEqual({ ok: false, reason: 'locked' });
    });

    it('lets an outage surface instead of calling the code wrong', async () => {
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      twilio.check.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 503 }));
      await expect(consumeOtp({ scope: 'emcr', phone: PHONE }, '123456')).rejects.toThrow('boom');
    });

    it('a code sent by the local provider still checks locally after the switch', async () => {
      delete process.env.OTP_PROVIDER;
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      process.env.OTP_PROVIDER = 'verify';
      expect(await consumeOtp({ scope: 'emcr', phone: PHONE }, sentCode())).toMatchObject({ ok: true });
      expect(twilio.check).not.toHaveBeenCalled();
    });
  });

  describe('provider choice', () => {
    beforeEach(() => {
      twilio.start.mockResolvedValue({ status: 'pending' });
    });

    it('uses Verify in production when OTP_PROVIDER is unset, and never texts its own code', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      expect(await startOtp({ scope: 'emcr', phone: PHONE, message })).toBe(true);
      expect(twilio.start).toHaveBeenCalledWith({ to: PHONE, channel: 'sms' });
      expect(sms.send).not.toHaveBeenCalled();
      expect(store.rows[0].provider).toBe('verify');
    });

    it('does not fall back to local on an unknown OTP_PROVIDER in production', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      process.env.OTP_PROVIDER = 'Verify';
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      expect(sms.send).not.toHaveBeenCalled();
    });

    it('OTP_PROVIDER=local is the rollback in production', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      process.env.OTP_PROVIDER = 'local';
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      expect(twilio.start).not.toHaveBeenCalled();
      expect(sms.send).toHaveBeenCalled();
    });

    it('stays local in development unless asked for Verify', async () => {
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      expect(twilio.start).not.toHaveBeenCalled();
      process.env.OTP_PROVIDER = 'verify';
      await startOtp({ scope: 'emcr', phone: PHONE, message });
      expect(twilio.start).toHaveBeenCalled();
    });
  });

  describe('otpAvailable', () => {
    it('needs a Verify service for verify', () => {
      process.env.OTP_PROVIDER = 'verify';
      expect(otpAvailable()).toBe(true);
      delete process.env.TWILIO_VERIFY_SERVICE_SID;
      expect(otpAvailable()).toBe(false);
    });

    it('in production, a missing Verify service refuses even with an SMS sender set', () => {
      vi.stubEnv('NODE_ENV', 'production');
      sms.configured.mockReturnValue(true);
      delete process.env.TWILIO_VERIFY_SERVICE_SID;
      expect(otpAvailable()).toBe(false);
    });

    it('in production, local needs SMS configured; in development it does not', () => {
      sms.configured.mockReturnValue(false);
      expect(otpAvailable()).toBe(true);
      vi.stubEnv('NODE_ENV', 'production');
      process.env.OTP_PROVIDER = 'local';
      expect(otpAvailable()).toBe(false);
      sms.configured.mockReturnValue(true);
      expect(otpAvailable()).toBe(true);
    });
  });
});
