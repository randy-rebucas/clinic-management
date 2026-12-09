import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/mongodb', () => ({ default: vi.fn() }));
vi.mock('@/lib/data/emcr-accounts', () => ({ findEmcrAccount: vi.fn(), emcrLoginIdsLike: vi.fn(), setEmcrLoginIdIfNone: vi.fn() }));
vi.mock('@/lib/data/patient-family', () => ({ getFamilyRecord: vi.fn() }));
vi.mock('@/lib/data/tenants', () => ({ tenantLocationCodes: vi.fn() }));
vi.mock('@/lib/patient-family', () => ({ personRecordIds: vi.fn(async (id: unknown) => [id]) }));

import { Types } from 'mongoose';
import { emcrLoginIdsLike, findEmcrAccount, setEmcrLoginIdIfNone } from '@/lib/data/emcr-accounts';
import { getFamilyRecord } from '@/lib/data/patient-family';
import { tenantLocationCodes } from '@/lib/data/tenants';
import {
  baseLoginId,
  ensureLoginId,
  fullLoginId,
  nextFreeLoginId,
  parseLoginId,
  patientInitials,
} from '@/lib/emcr/login-id';

const ACCOUNT = new Types.ObjectId();
const SELF = new Types.ObjectId();
const CLINIC = new Types.ObjectId();

describe('login ID format', () => {
  it('takes the first letter of every name word, without accents', () => {
    expect(patientInitials('Juan', 'Dela Cruz')).toBe('jdc');
    expect(patientInitials('Ma. Clara', 'Santos')).toBe('mcs');
    expect(patientInitials('José Ñino', 'Peña')).toBe('jnp');
    expect(patientInitials('Ana Maria Luisa', 'De los Reyes')).toBe('amld');
  });

  it('builds <location>.<initials>.<YYYYMMDD>', () => {
    expect(baseLoginId('qc01', { firstName: 'Juan', lastName: 'Dela Cruz', dateOfBirth: new Date('1990-04-25T00:00:00Z') })).toBe(
      'qc01.jdc.19900425'
    );
    expect(baseLoginId(undefined, { firstName: 'Juan', lastName: 'Cruz', dateOfBirth: new Date('1990-04-25') })).toBeNull();
    expect(baseLoginId('qc01', { firstName: 'Juan', lastName: 'Cruz' })).toBeNull();
  });

  it('adds a tie-breaker for a second person with the same parts', () => {
    expect(nextFreeLoginId('qc01.jdc.19900425', [])).toBe('qc01.jdc.19900425');
    expect(nextFreeLoginId('qc01.jdc.19900425', ['qc01.jdc.19900425'])).toBe('qc01.jdc.19900425.2');
    expect(nextFreeLoginId('qc01.jdc.19900425', ['qc01.jdc.19900425', 'qc01.jdc.19900425.2'])).toBe('qc01.jdc.19900425.3');
  });

  it('reads only IDs on the eMCR domain', () => {
    expect(parseLoginId(' QC01.JDC.19900425@MyClinicSoft.Solutions ')).toBe('qc01.jdc.19900425');
    expect(parseLoginId('qc01.jdc.19900425.2@myclinicsoft.solutions')).toBe('qc01.jdc.19900425.2');
    expect(parseLoginId('qc01.jdc.19900425@gmail.com')).toBeNull();
    expect(parseLoginId('juan@myclinicsoft.solutions')).toBeNull();
    expect(fullLoginId('qc01.jdc.19900425')).toBe('qc01.jdc.19900425@myclinicsoft.solutions');
  });
});

describe('ensureLoginId', () => {
  const account = (extra: Record<string, unknown>) => vi.mocked(findEmcrAccount).mockResolvedValue({ _id: String(ACCOUNT), ...extra } as any);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getFamilyRecord).mockResolvedValue({
      _id: String(SELF),
      firstName: 'Juan',
      lastName: 'Dela Cruz',
      dateOfBirth: new Date('1990-04-25T00:00:00Z'),
      tenantIds: [String(CLINIC)],
    } as any);
    vi.mocked(tenantLocationCodes).mockResolvedValue(new Map([[String(CLINIC), 'qc01']]));
    vi.mocked(emcrLoginIdsLike).mockResolvedValue([]);
    vi.mocked(setEmcrLoginIdIfNone).mockResolvedValue(true);
  });

  it('keeps an ID already given', async () => {
    account({ loginId: 'mk02.jdc.19900425', selfPatientId: String(SELF) });
    expect(await ensureLoginId(ACCOUNT)).toBe('mk02.jdc.19900425');
    expect(setEmcrLoginIdIfNone).not.toHaveBeenCalled();
  });

  it('gives none to a guardian-only account', async () => {
    account({});
    expect(await ensureLoginId(ACCOUNT)).toBeNull();
  });

  it('gives none while no clinic of the person has a location code', async () => {
    account({ selfPatientId: String(SELF) });
    vi.mocked(tenantLocationCodes).mockResolvedValue(new Map());
    expect(await ensureLoginId(ACCOUNT)).toBeNull();
  });

  it('prefers the given clinic and takes the next free tie-breaker', async () => {
    account({ selfPatientId: String(SELF) });
    const OTHER = String(new Types.ObjectId());
    vi.mocked(tenantLocationCodes).mockResolvedValue(new Map([[String(CLINIC), 'qc01'], [OTHER, 'mk02']]));
    vi.mocked(emcrLoginIdsLike).mockResolvedValue(['mk02.jdc.19900425']);
    expect(await ensureLoginId(ACCOUNT, OTHER)).toBe('mk02.jdc.19900425.2');
    expect(setEmcrLoginIdIfNone).toHaveBeenCalledWith(String(ACCOUNT), 'mk02.jdc.19900425.2');
  });

  it('retries when another account took the same ID at the same moment', async () => {
    account({ selfPatientId: String(SELF) });
    vi.mocked(emcrLoginIdsLike).mockResolvedValueOnce([]).mockResolvedValueOnce(['qc01.jdc.19900425']);
    vi.mocked(setEmcrLoginIdIfNone).mockRejectedValueOnce(Object.assign(new Error('dup'), { cause: { code: '23505' } }));
    expect(await ensureLoginId(ACCOUNT)).toBe('qc01.jdc.19900425.2');
  });

  it('keeps the ID another request gave this account first', async () => {
    account({ selfPatientId: String(SELF) });
    vi.mocked(setEmcrLoginIdIfNone).mockResolvedValue(false);
    vi.mocked(findEmcrAccount).mockResolvedValueOnce({ _id: String(ACCOUNT), selfPatientId: String(SELF) } as any);
    vi.mocked(findEmcrAccount).mockResolvedValueOnce({ _id: String(ACCOUNT), loginId: 'qc01.jdc.19900425' } as any);
    expect(await ensureLoginId(ACCOUNT)).toBe('qc01.jdc.19900425');
  });
});
