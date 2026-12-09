import { describe, it, expect, beforeEach, vi } from 'vitest';
import bcrypt from 'bcryptjs';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/mongodb', () => ({ default: vi.fn() }));
vi.mock('@/lib/data/emcr-accounts', () => ({
  saveEmcrAccountPassword: vi.fn(),
  clearEmcrAccountPassword: vi.fn(),
  findEmcrAccountWithPassword: vi.fn(),
}));
vi.mock('@/lib/emcr/account', () => ({ forgetAccountCache: vi.fn(), findAccountForSession: vi.fn() }));
vi.mock('@/lib/emcr/login-id', () => ({ ensureLoginId: vi.fn() }));
vi.mock('@/lib/data/patient-auth', () => ({ replacePatientPasswords: vi.fn() }));
vi.mock('@/lib/patient-family', () => ({ personRecordIds: vi.fn() }));
vi.mock('@/app/lib/dal', () => ({ revokeEmcrAccountSessions: vi.fn() }));
vi.mock('@/app/api/patients/auth/shared', () => ({
  dummyPasswordHash: () => '$2a$04$abcdefghijklmnopqrstuu1Yq0xqQ2oS0mGk0n7u5qk1m3X3vZb0a',
  revokeAllPatientAccess: vi.fn(),
}));

import { Types } from 'mongoose';
import { clearEmcrAccountPassword, findEmcrAccountWithPassword, saveEmcrAccountPassword } from '@/lib/data/emcr-accounts';
import { findAccountForSession } from '@/lib/emcr/account';
import { replacePatientPasswords } from '@/lib/data/patient-auth';
import { personRecordIds } from '@/lib/patient-family';
import { revokeAllPatientAccess } from '@/app/api/patients/auth/shared';
import { revokeEmcrAccountSessions } from '@/app/lib/dal';
import {
  authenticateAccountPassword,
  cancelClinicPassword,
  generateTempPassword,
  passwordProblem,
  applyPatientPasswordChange,
  replaceRecordPasswords,
  setAccountPassword,
} from '@/lib/emcr/password';

const PHONE = '+639171234567';
const CLINIC = new Types.ObjectId();
/** The account write of setAccountPassword: [id, { hash, by, tenant }]. */
const saved = (n = 0) => vi.mocked(saveEmcrAccountPassword).mock.calls[n] as [string, { hash: string; by: string; tenant: unknown }];
/** The record write of replaceRecordPasswords: [ids, hash, { onlyTenant, clearTenant }]. */
const replaced = () => vi.mocked(replacePatientPasswords).mock.calls[0] as [string[], string, { onlyTenant?: string | null; clearTenant: boolean }];

describe('applyPatientPasswordChange', () => {
  const ACCOUNT = new Types.ObjectId();
  const OWN = new Types.ObjectId();
  const SIBLING = new Types.ObjectId();
  const session = { patientId: String(OWN) };
  const hasAccount = (extra: Record<string, unknown> = {}) =>
    vi.mocked(findAccountForSession).mockResolvedValue({ _id: ACCOUNT, passwordSetAt: new Date(), ...extra } as any);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(personRecordIds).mockResolvedValue([OWN, SIBLING]);
    vi.mocked(saveEmcrAccountPassword).mockResolvedValue(true);
  });

  it("replaces the person's other patient passwords and signs those records out", async () => {
    hasAccount();
    await applyPatientPasswordChange(session, 'brand-new-pw', { phoneProven: false });
    const [ids, hash, options] = replaced();
    expect(ids).toEqual([String(SIBLING)]);
    expect(await bcrypt.compare('brand-new-pw', hash)).toBe(true);
    expect(options).toEqual({ onlyTenant: null, clearTenant: false });
    expect(vi.mocked(revokeAllPatientAccess).mock.calls).toEqual([[String(SIBLING)]]);
  });

  it("keeps a clinic-scoped session to its clinic's records and sessions", async () => {
    hasAccount();
    await applyPatientPasswordChange({ ...session, tid: String(CLINIC) }, 'brand-new-pw', { phoneProven: false });
    expect(replaced()[2].onlyTenant).toBe(String(CLINIC));
    expect(revokeAllPatientAccess).not.toHaveBeenCalled();
  });

  it('proving the phone lifts the scope and the ties', async () => {
    hasAccount();
    await applyPatientPasswordChange({ ...session, tid: String(CLINIC) }, 'brand-new-pw', { phoneProven: true });
    expect(replaced()[2]).toEqual({ onlyTenant: null, clearTenant: true });
    expect(revokeAllPatientAccess).toHaveBeenCalledTimes(1);
  });

  it('a person with one record has nothing else to change', async () => {
    vi.mocked(personRecordIds).mockResolvedValue([OWN]);
    await replaceRecordPasswords(OWN, 'brand-new-pw', {}, { phoneProven: false, exceptId: String(OWN) });
    expect(replacePatientPasswords).not.toHaveBeenCalled();
  });

  it("replaces the account's password, so the phone sign-in doesn't keep the old one", async () => {
    hasAccount();
    await applyPatientPasswordChange(session, 'brand-new-pw', { phoneProven: false });
    const [id, values] = saved();
    expect(id).toBe(String(ACCOUNT));
    expect(await bcrypt.compare('brand-new-pw', values.hash)).toBe(true);
    expect(values.tenant).toBe('keep');
  });

  it('lifts the clinic tie once the phone is proven', async () => {
    hasAccount({ passwordTenantId: CLINIC });
    await applyPatientPasswordChange({ ...session, tid: String(CLINIC) }, 'brand-new-pw', { phoneProven: true });
    expect(saved()[1].tenant).toBeNull();
  });

  it('gives an account without a password none', async () => {
    vi.mocked(findAccountForSession).mockResolvedValue({ _id: ACCOUNT } as any);
    await applyPatientPasswordChange(session, 'brand-new-pw', { phoneProven: true });
    expect(saveEmcrAccountPassword).not.toHaveBeenCalled();
  });

  it('a clinic-scoped session cannot replace a password that reaches every clinic', async () => {
    hasAccount();
    await applyPatientPasswordChange({ ...session, tid: String(CLINIC) }, 'brand-new-pw', { phoneProven: false });
    expect(saveEmcrAccountPassword).not.toHaveBeenCalled();
  });

  it("a clinic-scoped session cannot replace another clinic's password", async () => {
    hasAccount({ passwordTenantId: new Types.ObjectId() });
    await applyPatientPasswordChange({ ...session, tid: String(CLINIC) }, 'brand-new-pw', { phoneProven: false });
    expect(saveEmcrAccountPassword).not.toHaveBeenCalled();
  });

  it("a clinic-scoped session replaces its own clinic's password and keeps the tie", async () => {
    hasAccount({ passwordTenantId: CLINIC });
    await applyPatientPasswordChange({ ...session, tid: String(CLINIC) }, 'brand-new-pw', { phoneProven: false });
    expect(saved()[1].tenant).toBe('keep');
  });
});

describe('eMCR account passwords', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(saveEmcrAccountPassword).mockResolvedValue(true);
  });

  it('temporary passwords are 10 readable characters and long enough', () => {
    for (let i = 0; i < 20; i++) {
      const temp = generateTempPassword();
      expect(temp).toMatch(/^[a-hjkmnp-z2-9]{10}$/);
      expect(passwordProblem(temp)).toBeNull();
    }
  });

  it('rejects short passwords', () => {
    expect(passwordProblem('short')).toMatch(/at least 8/);
    expect(passwordProblem(undefined)).not.toBeNull();
  });

  it('a staff-set password must be changed; a user-set one need not', async () => {
    const id = new Types.ObjectId();
    await setAccountPassword(id, 'temp-pass-1', 'staff', CLINIC);
    expect(saved(0)[1].by).toBe('staff');
    await setAccountPassword(id, 'Mine-12345', 'user');
    expect(saved(1)[1].by).toBe('user');
  });

  it("replacing a password ends the account's guardian sessions; so does cancelling a clinic password", async () => {
    const id = new Types.ObjectId();
    await setAccountPassword(id, 'Mine-12345', 'user');
    expect(revokeEmcrAccountSessions).toHaveBeenCalledWith(String(id));
    await cancelClinicPassword(id);
    expect(revokeEmcrAccountSessions).toHaveBeenCalledTimes(2);
  });

  it("a first password keeps the account's guardian sessions (older apps don't ask for a fresh pair)", async () => {
    vi.mocked(saveEmcrAccountPassword).mockResolvedValue(false);
    await setAccountPassword(new Types.ObjectId(), 'Mine-12345', 'user');
    expect(saveEmcrAccountPassword).toHaveBeenCalled();
    expect(revokeEmcrAccountSessions).not.toHaveBeenCalled();
  });

  it('a staff-set password is tied to its clinic, and refused without one', async () => {
    const id = new Types.ObjectId();
    await setAccountPassword(id, 'temp-pass-1', 'staff', CLINIC);
    expect(saved()[1].tenant).toBe(String(CLINIC));
    await expect(setAccountPassword(id, 'temp-pass-1', 'staff')).rejects.toThrow();
  });

  it('replacing a password lifts the clinic tie only after phone proof', async () => {
    const id = new Types.ObjectId();
    await setAccountPassword(id, 'Mine-12345', 'user');
    expect(saved(0)[1].tenant).toBe('keep');
    await setAccountPassword(id, 'Mine-12345', 'user', undefined, { phoneProven: true });
    expect(saved(1)[1].tenant).toBeNull();
  });

  it('cancelling a clinic password removes it completely', async () => {
    const id = new Types.ObjectId();
    await cancelClinicPassword(id);
    expect(clearEmcrAccountPassword).toHaveBeenCalledWith(String(id));
  });

  it('signs in with the right password and hides the hash', async () => {
    const hash = await bcrypt.hash('Correct-123', 4);
    vi.mocked(findEmcrAccountWithPassword).mockResolvedValue({ account: { _id: 'a1', phone: PHONE }, password: hash });
    const account = await authenticateAccountPassword({ phone: PHONE }, 'Correct-123');
    expect(account).toEqual({ _id: 'a1', phone: PHONE });
    expect(findEmcrAccountWithPassword).toHaveBeenCalledWith({ phone: PHONE });
  });

  it('refuses a wrong password, a number without a password, and a disabled account', async () => {
    const hash = await bcrypt.hash('Correct-123', 4);
    vi.mocked(findEmcrAccountWithPassword).mockResolvedValueOnce({ account: { _id: 'a1' }, password: hash });
    expect(await authenticateAccountPassword({ phone: PHONE }, 'Wrong-123')).toBeNull();
    vi.mocked(findEmcrAccountWithPassword).mockResolvedValueOnce({ account: { _id: 'a1' }, password: null });
    expect(await authenticateAccountPassword({ phone: PHONE }, 'Correct-123')).toBeNull();
    vi.mocked(findEmcrAccountWithPassword).mockResolvedValueOnce({ account: { _id: 'a1', disabled: true }, password: hash });
    expect(await authenticateAccountPassword({ phone: PHONE }, 'Correct-123')).toBeNull();
  });
});
