import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/mongodb', () => ({ default: vi.fn() }));
vi.mock('@/lib/data/patient-auth', () => ({
  patientSessionState: vi.fn(),
  bumpPatientSessionVersion: vi.fn().mockResolvedValue(3),
  addRevokedPatientToken: vi.fn(),
  setPatientLoginQr: vi.fn(),
  clearPatientLoginQr: vi.fn(),
  redeemPatientLoginQrHash: vi.fn(),
  passwordCandidates: vi.fn(),
  getSignInPatient: vi.fn(),
}));
vi.mock('@/models/MobileDevice', () => ({ default: { updateMany: vi.fn() } }));
vi.mock('@/models/HealthSummaryShareLink', () => ({ default: { updateMany: vi.fn() } }));
vi.mock('@/models/EmcrAccount', () => ({ default: { findById: vi.fn(), findByIdAndUpdate: vi.fn() } }));
vi.mock('@/app/lib/refresh-tokens', () => ({ issueRefreshToken: vi.fn().mockResolvedValue('rt'), REFRESH_TOKEN_TTL_SECONDS: 60 }));

import { SignJWT } from 'jose';
import {
  addRevokedPatientToken,
  passwordCandidates,
  patientSessionState,
  redeemPatientLoginQrHash,
  setPatientLoginQr,
} from '@/lib/data/patient-auth';
import HealthSummaryShareLink from '@/models/HealthSummaryShareLink';
import EmcrAccount from '@/models/EmcrAccount';
import { isFreshOtpSession, issuePatientToken, revokeEmcrAccountSessions, revokePatientToken, verifyPatientSession } from '@/app/lib/dal';
import {
  authenticatePatientPassword,
  hashLoginQrToken,
  issuePatientLoginQr,
  LOGIN_QR_TTL_MINUTES,
  phoneRateKey,
  phoneVariants,
  redeemPatientLoginQr,
  revokeAllPatientAccess,
} from '@/app/api/patients/auth/shared';

const PATIENT_ID = '507f1f77bcf86cd799439033';
const TENANT_A = '507f1f77bcf86cd799439011';
const subject = { _id: PATIENT_ID, patientCode: 'P-1', email: 'p@x.y', sessionVersion: 2 };
const lean = (value: unknown) => ({ lean: vi.fn().mockResolvedValue(value) });

function patientState(state: { active?: boolean; sessionVersion?: number; revokedSessions?: { jti: string }[] } | null) {
  vi.mocked(patientSessionState).mockResolvedValue(
    state && { active: state.active !== false, sessionVersion: state.sessionVersion ?? 0, revoked: (state.revokedSessions ?? []).map((r) => r.jti) }
  );
}

describe('patient token claims (tid / amr)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('round-trips tid and amr through issue and verify', async () => {
    patientState({ active: true, sessionVersion: 2 });
    const token = await issuePatientToken(subject, { tid: TENANT_A, amr: 'qr' });
    const session = await verifyPatientSession(token);
    expect(session).toMatchObject({ patientId: PATIENT_ID, tid: TENANT_A, amr: 'qr' });
  });

  it('omits tid when the sign-in is unscoped', async () => {
    patientState({ active: true, sessionVersion: 2 });
    const session = await verifyPatientSession(await issuePatientToken(subject, { amr: 'otp' }));
    expect(session?.tid).toBeUndefined();
    expect(session?.amr).toBe('otp');
  });

  it('refuses to sign a malformed tid', async () => {
    await expect(issuePatientToken(subject, { tid: 'clinic-a' })).rejects.toThrow();
  });

  it('rejects a token whose tid claim is malformed rather than treating it as unscoped', async () => {
    patientState({ active: true, sessionVersion: 0 });
    const key = new TextEncoder().encode('default-secret-key-change-in-production-dev-only');
    const forged = await new SignJWT({ typ: 'patient', type: 'patient', patientId: PATIENT_ID, pv: 0, tid: { $ne: null } })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(key);
    expect(await verifyPatientSession(forged)).toBeNull();
  });

  it('counts only a recent OTP sign-in as fresh phone proof', () => {
    const now = Math.floor(Date.now() / 1000);
    expect(isFreshOtpSession({ amr: 'otp', iat: now - 60 })).toBe(true);
    expect(isFreshOtpSession({ amr: 'otp', iat: now - 16 * 60 })).toBe(false);
    expect(isFreshOtpSession({ amr: 'qr', iat: now })).toBe(false);
    expect(isFreshOtpSession({ iat: now })).toBe(false);
  });
});

describe('guardian sessions follow the eMCR account session version (av)', () => {
  beforeEach(() => vi.clearAllMocks());
  const ACC = '507f1f77bcf86cd799439077';
  const accountVersion = (sessionVersion: number) =>
    vi.mocked(EmcrAccount.findById).mockReturnValue({ select: vi.fn().mockReturnValue(lean({ sessionVersion })) } as any);

  it("ends guardian tokens on a bump, keeps the holder's own, and reads a token without av as 0", async () => {
    patientState({ active: true, sessionVersion: 2 });
    accountVersion(0);
    const guardian = await issuePatientToken(subject, { acc: ACC, rel: 'guardian' });
    const own = await issuePatientToken(subject, { acc: ACC });
    const key = new TextEncoder().encode('default-secret-key-change-in-production-dev-only');
    const legacy = await new SignJWT({ typ: 'patient', type: 'patient', patientId: PATIENT_ID, pv: 2, acc: ACC, rel: 'guardian' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(key);
    expect(await verifyPatientSession(guardian)).toMatchObject({ rel: 'guardian', av: 0 });
    expect(await verifyPatientSession(legacy)).not.toBeNull();

    vi.mocked(EmcrAccount.findByIdAndUpdate).mockReturnValue(lean({ sessionVersion: 1 }) as any);
    vi.mocked(HealthSummaryShareLink.updateMany).mockClear();
    await revokeEmcrAccountSessions(ACC);
    // Share links made through the account (a family member's summary) end with its sessions.
    const [shareFilter, shareUpdate] = vi.mocked(HealthSummaryShareLink.updateMany).mock.calls[0] as any[];
    expect(String(shareFilter.account)).toBe(ACC);
    expect(shareFilter).toMatchObject({ revokedAt: null, expiresAt: { $gt: expect.any(Date) } });
    expect(shareUpdate).toEqual({ $set: { revokedAt: expect.any(Date) } });
    accountVersion(1);
    expect(await verifyPatientSession(guardian)).toBeNull();
    expect(await verifyPatientSession(legacy)).toBeNull();
    expect(await verifyPatientSession(own)).not.toBeNull();
    expect(await verifyPatientSession(await issuePatientToken(subject, { acc: ACC, rel: 'guardian' }))).toMatchObject({ av: 1 });
  });

  it('accepts a guardian token newer than this instance has cached (bumped elsewhere), then rejects the old one', async () => {
    const OTHER_ACC = '507f1f77bcf86cd799439088';
    patientState({ active: true, sessionVersion: 2 });
    accountVersion(3);
    const before = await issuePatientToken(subject, { acc: OTHER_ACC, rel: 'guardian' });
    expect(await verifyPatientSession(before)).toMatchObject({ av: 3 }); // cached at 3
    // Another instance bumped the account and issued a fresh pair; this one still caches 3.
    accountVersion(4);
    const after = await issuePatientToken(subject, { acc: OTHER_ACC, rel: 'guardian' });
    expect(await verifyPatientSession(after)).toMatchObject({ av: 4 });
    expect(await verifyPatientSession(before)).toBeNull();
  });
});

// The refresh-token scope (tid, acc, rel, av, pwc) round trip: __tests__/integration/refresh-tokens.int.test.ts.

describe('login QR', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is issued for 15 minutes with the issuing clinic recorded', async () => {
    const { qrData, expiresAt } = await issuePatientLoginQr(PATIENT_ID, { tenantId: TENANT_A });
    expect(LOGIN_QR_TTL_MINUTES).toBe(15);
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000);
    expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(14 * 60 * 1000);
    const [id, values] = vi.mocked(setPatientLoginQr).mock.calls[0];
    const token = JSON.parse(qrData).token;
    expect(id).toBe(PATIENT_ID);
    expect(values).toEqual({ hash: hashLoginQrToken(token), expiresAt, tenantId: TENANT_A });
  });

  it('self-issued QR without a scope clears any previous scope', async () => {
    await issuePatientLoginQr(PATIENT_ID);
    expect(vi.mocked(setPatientLoginQr).mock.calls[0][1].tenantId).toBeNull();
  });

  // The single-use update itself: __tests__/integration/patient-auth.int.test.ts.
  it('redeems by the hash of the token and hands back the clinic scope', async () => {
    const token = 'Q'.repeat(43);
    vi.mocked(redeemPatientLoginQrHash)
      .mockResolvedValueOnce({ patient: { _id: PATIENT_ID } as any, tid: TENANT_A })
      .mockResolvedValueOnce(null);

    const first = await redeemPatientLoginQr(token);
    expect(first?.tid).toBe(TENANT_A);
    expect(vi.mocked(redeemPatientLoginQrHash).mock.calls[0][0]).toBe(hashLoginQrToken(token));

    // A second scan of the same QR finds nothing to redeem.
    expect(await redeemPatientLoginQr(token)).toBeNull();
  });
});

describe('phone matching', () => {
  it('matches every stored spelling of a Philippine number', () => {
    expect(new Set(phoneVariants('0917 123 4567'))).toEqual(
      new Set(['0917 123 4567', '+639171234567', '639171234567', '09171234567', '9171234567'])
    );
  });

  it('shares one rate-limit bucket across spellings', () => {
    expect(phoneRateKey('09171234567')).toBe(phoneRateKey('+63 917 123 4567'));
  });
});

describe('email + password sign-in', () => {
  beforeEach(() => vi.clearAllMocks());
  const findReturning = (rows: unknown[]) => vi.mocked(passwordCandidates).mockResolvedValue(rows as any);

  it('tries every record with that email, not just the first', async () => {
    const bcrypt = (await import('bcryptjs')).default;
    const other = await bcrypt.hash('someone-else', 4);
    const mine = await bcrypt.hash('my-password', 4);
    findReturning([
      { _id: 'a', password: other, active: true },
      { _id: 'b', password: mine, active: true, passwordTenantId: TENANT_A },
    ]);
    const result = await authenticatePatientPassword('p@x.y', 'my-password');
    expect(result).toMatchObject({ ok: true, tid: TENANT_A });
    expect(result.ok && result.patient._id).toBe('b');
    expect(vi.mocked(passwordCandidates).mock.calls[0][2]).toBeUndefined();
  });

  it('reports an inactive match separately', async () => {
    const bcrypt = (await import('bcryptjs')).default;
    findReturning([{ _id: 'a', password: await bcrypt.hash('pw-123456', 4), active: false }]);
    expect(await authenticatePatientPassword('p@x.y', 'pw-123456')).toMatchObject({ ok: false, reason: 'inactive' });
  });

  it('no candidates → invalid (after a dummy compare)', async () => {
    findReturning([]);
    expect(await authenticatePatientPassword('nobody@x.y', 'whatever')).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('signing out one patient device', () => {
  beforeEach(() => vi.clearAllMocks());

  it('stops that token working and leaves other tokens alone', async () => {
    patientState({ active: true, sessionVersion: 2 });
    const phone = await issuePatientToken(subject, { amr: 'otp' });
    const laptop = await issuePatientToken(subject, { amr: 'otp' });
    const signedIn = await verifyPatientSession(phone);
    expect(typeof signedIn?.jti).toBe('string');

    await revokePatientToken(phone);
    expect(vi.mocked(addRevokedPatientToken).mock.calls[0].slice(0, 2)).toEqual([PATIENT_ID, signedIn!.jti]);

    patientState({ active: true, sessionVersion: 2, revokedSessions: [{ jti: signedIn!.jti! }] });
    expect(await verifyPatientSession(phone)).toBeNull();
    expect(await verifyPatientSession(laptop)).not.toBeNull();
  });
});

describe('revokeAllPatientAccess', () => {
  beforeEach(() => vi.clearAllMocks());

  it("also revokes the patient's live health-summary share links (theirs and those made for family)", async () => {
    await revokeAllPatientAccess(PATIENT_ID);
    const [filter, update] = vi.mocked(HealthSummaryShareLink.updateMany).mock.calls[0] as any[];
    expect(filter.$or.map((c: Record<string, unknown>) => String(Object.values(c)[0]))).toEqual([PATIENT_ID, PATIENT_ID]);
    expect(Object.keys(filter.$or[0])).toEqual(['patient']);
    expect(Object.keys(filter.$or[1])).toEqual(['sharedBy']);
    expect(filter.revokedAt).toBeNull();
    expect(filter.expiresAt).toEqual({ $gt: expect.any(Date) });
    expect(update).toEqual({ $set: { revokedAt: expect.any(Date) } });
  });
});
