import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/mongodb', () => ({ default: vi.fn() }));
vi.mock('@/lib/data/patient-auth', () => ({ findActivePatientOnPhone: vi.fn(), getSignInPatient: vi.fn() }));
vi.mock('@/models/MobileDevice', () => ({ default: {} }));
vi.mock('@/lib/otp', () => ({ consumeOtp: vi.fn(), startOtp: vi.fn() }));

import { Types } from 'mongoose';
import { findActivePatientOnPhone, getSignInPatient } from '@/lib/data/patient-auth';
import { consumeOtp } from '@/lib/otp';
import { consumePatientOtp } from '@/app/api/patients/auth/shared';

const OWN = '507f1f77bcf86cd799439011';
const SIBLING = new Types.ObjectId('507f1f77bcf86cd799439022');
const TENANT = '507f1f77bcf86cd799439055';
/** A record as getSignInPatient returns it. */
const record = (extra: Record<string, unknown>) => ({ _id: OWN, active: true, ...extra }) as any;
const PHONE = '+639171234567';

describe('consumePatientOtp', () => {
  beforeEach(() => vi.clearAllMocks());

  it('by phone: opens the record the code was sent for, and it must still carry the number', async () => {
    vi.mocked(consumeOtp).mockResolvedValue({ ok: true, phone: PHONE, patientId: new Types.ObjectId(OWN) });
    vi.mocked(findActivePatientOnPhone).mockResolvedValue(record({}));

    const result = await consumePatientOtp({ phone: '09171234567' }, '123456');

    expect(result).toMatchObject({ ok: true, patient: { _id: OWN } });
    expect(consumeOtp).toHaveBeenCalledWith({ scope: 'patient', phone: PHONE }, '123456');
    // The record the code was sent for, active, still on that number (its own or, for a minor,
    // a contact number: see the patient-auth integration test), in any stored spelling.
    const [id, variants, tenantId] = vi.mocked(findActivePatientOnPhone).mock.calls[0];
    expect(id).toBe(OWN);
    expect(variants).toContain(PHONE);
    expect(tenantId).toBeUndefined();
  });

  it('by phone: refuses a clinic the record does not belong to', async () => {
    vi.mocked(consumeOtp).mockResolvedValue({ ok: true, phone: PHONE, patientId: new Types.ObjectId(OWN) });
    vi.mocked(findActivePatientOnPhone).mockResolvedValue(null as any);

    expect(await consumePatientOtp({ phone: PHONE, tenantId: TENANT }, '123456')).toEqual({ ok: false, reason: 'invalid' });
    expect(vi.mocked(findActivePatientOnPhone).mock.calls[0][2]).toBe(TENANT);
  });

  it('by phone: an unroutable number never reaches a check', async () => {
    expect(await consumePatientOtp({ phone: 'abc' }, '123456')).toEqual({ ok: false, reason: 'invalid' });
    expect(consumeOtp).not.toHaveBeenCalled();
  });

  it('by phone: passes the failure through', async () => {
    vi.mocked(consumeOtp).mockResolvedValue({ ok: false, reason: 'locked' });
    expect(await consumePatientOtp({ phone: PHONE }, '123456')).toEqual({ ok: false, reason: 'locked' });
    expect(findActivePatientOnPhone).not.toHaveBeenCalled();
  });

  it("by record: a code sent to the record's own phone proves it", async () => {
    vi.mocked(consumeOtp).mockResolvedValue({ ok: true, phone: PHONE, patientId: new Types.ObjectId(OWN) });
    vi.mocked(getSignInPatient).mockResolvedValue(record({ phone: PHONE }));

    expect(await consumePatientOtp({ patientId: String(OWN) }, '123456')).toMatchObject({ ok: true });
    expect(consumeOtp).toHaveBeenCalledTimes(1);
    expect(consumeOtp).toHaveBeenCalledWith({ scope: 'patient', phone: PHONE }, '123456');
  });

  it('by record: a code sent to a contact number proves nothing', async () => {
    // A minor with no phone of their own: the code went to the contact number, for this record.
    vi.mocked(getSignInPatient).mockResolvedValue(record({ phone: '' }));

    expect(await consumePatientOtp({ patientId: String(OWN) }, '123456')).toEqual({ ok: false, reason: 'invalid' });
    expect(consumeOtp).not.toHaveBeenCalled();
  });

  it("by record: never looks a challenge up by the record's id", async () => {
    vi.mocked(consumeOtp).mockResolvedValue({ ok: false, reason: 'invalid', noChallenge: true });
    vi.mocked(getSignInPatient).mockResolvedValue(record({ phone: '09990000000' }));

    await consumePatientOtp({ patientId: String(OWN) }, '123456');

    expect(vi.mocked(consumeOtp).mock.calls.every(([selector]) => !('patientId' in selector))).toBe(true);
  });

  it("by record: on a shared number, accepts a code sent to the record's own phone for a sibling record", async () => {
    vi.mocked(consumeOtp).mockResolvedValue({ ok: true, phone: PHONE, patientId: SIBLING });
    vi.mocked(getSignInPatient).mockResolvedValue(record({ phone: '09171234567' }));

    const result = await consumePatientOtp({ patientId: String(OWN) }, '123456');

    expect(result).toMatchObject({ ok: true, patient: { _id: OWN } });
    expect(consumeOtp).toHaveBeenLastCalledWith({ scope: 'patient', phone: PHONE }, '123456');
  });

  it('by record: a wrong code fails after one check', async () => {
    vi.mocked(consumeOtp).mockResolvedValue({ ok: false, reason: 'invalid' });
    vi.mocked(getSignInPatient).mockResolvedValue(record({ phone: PHONE }));

    expect(await consumePatientOtp({ patientId: String(OWN) }, '123456')).toEqual({ ok: false, reason: 'invalid' });
    expect(consumeOtp).toHaveBeenCalledTimes(1);
  });
});

describe('consumePatientOtp: inactive records', () => {
  beforeEach(() => vi.clearAllMocks());

  it('by record: an inactive record proves nothing', async () => {
    vi.mocked(getSignInPatient).mockResolvedValue({ _id: '507f1f77bcf86cd799439011', active: false, phone: '+639171234567' } as any);
    expect(await consumePatientOtp({ patientId: '507f1f77bcf86cd799439011' }, '123456')).toEqual({ ok: false, reason: 'invalid' });
    expect(consumeOtp).not.toHaveBeenCalled();
  });
});
