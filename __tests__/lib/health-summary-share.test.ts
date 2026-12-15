import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { randomBytes } from 'crypto';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/logger', () => ({ default: { error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/audit', () => ({ createAuditLog: vi.fn(), recordPatientRefused: vi.fn() }));
vi.mock('@/lib/middleware/rate-limit', () => ({
  consumeRateLimit: vi.fn(async () => ({ allowed: true })),
  getClientIp: vi.fn(() => '203.0.113.7'),
}));
vi.mock('@/lib/data/patients', () => ({ getPatientRecord: vi.fn() }));
vi.mock('@/lib/data/share-links', () => ({
  countLiveShareLinks: vi.fn(),
  insertShareLink: vi.fn(),
  listShareLinksSince: vi.fn(),
  noteShareLinkOpened: vi.fn(),
  revokeOwnShareLink: vi.fn(),
  shareLinkByTokenHash: vi.fn(),
}));
vi.mock('@/lib/patient-family', () => ({ familyAccess: vi.fn() }));
vi.mock('@/lib/emcr/account', () => ({ accountAccess: vi.fn() }));
vi.mock('@/app/api/patients/me/_lib/linked-records', () => ({
  linkedRecords: vi.fn(async (p: { _id: unknown; tenantIds?: unknown[] }) => ({ patientIds: [p._id], tenantIds: p.tenantIds ?? [], records: [] })),
}));
vi.mock('@/lib/health-summary-pdf', () => ({ renderHealthSummaryPdf: vi.fn() }));

import * as shareData from '@/lib/data/share-links';
import { getPatientRecord } from '@/lib/data/patients';
import { createAuditLog } from '@/lib/audit';
import { consumeRateLimit } from '@/lib/middleware/rate-limit';
import { familyAccess } from '@/lib/patient-family';
import { accountAccess } from '@/lib/emcr/account';
import { renderHealthSummaryPdf } from '@/lib/health-summary-pdf';
import {
  cleanShareLabel,
  createShareLink,
  generateShareToken,
  hashShareToken,
  isWellFormedShareToken,
  logShareLinkEvent,
  MAX_ACTIVE_SHARE_LINKS,
  parseShareLinkInput,
  resolveShareLink,
  revokeShareLink,
  shareLinkStatus,
  toShareLinkView,
  type ShareLinkLean,
} from '@/lib/health-summary-share';
import { GET as openShare } from '@/app/api/share/[token]/route';

const hexId = () => randomBytes(12).toString('hex');
const PATIENT = hexId();
const PARENT = hexId();
const ACCOUNT = hexId();
const CLINIC_A = hexId();
const CLINIC_B = hexId();
const NOW = new Date('2026-10-30T00:00:00Z');
const DAY = 86_400_000;


function link(overrides: Partial<ShareLinkLean> = {}): ShareLinkLean {
  return {
    _id: hexId(),
    patient: PATIENT,
    label: 'Dr. Santos, cardiology',
    expiresAt: new Date(NOW.getTime() + DAY),
    revokedAt: null,
    accessCount: 0,
    lastAccessedAt: null,
    createdAt: new Date(NOW.getTime() - DAY),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(consumeRateLimit).mockResolvedValue({ allowed: true } as any);
});

describe('share tokens', () => {
  it('are 256-bit, URL-safe and unique', () => {
    const a = generateShareToken();
    const b = generateShareToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(isWellFormedShareToken(a)).toBe(true);
  });

  it('are stored only as a hash', () => {
    const token = generateShareToken();
    expect(hashShareToken(token)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashShareToken(token)).not.toContain(token);
    expect(hashShareToken(token)).toBe(hashShareToken(token));
  });

  it('rejects malformed tokens without a lookup', async () => {
    for (const bad of ['', 'short', 'x'.repeat(44), 'a.b', 42, null]) expect(isWellFormedShareToken(bad)).toBe(false);
    expect(await resolveShareLink('../../etc', NOW)).toEqual({ ok: false, reason: 'invalid' });
    expect(shareData.shareLinkByTokenHash).not.toHaveBeenCalled();
  });
});

describe('input', () => {
  it('accepts only the three durations', () => {
    expect(parseShareLinkInput({ duration: '7d' })).toEqual({ ok: true, value: { duration: '7d' } });
    for (const duration of ['1y', '', undefined, 'toString', '__proto__']) {
      expect(parseShareLinkInput({ duration }).ok).toBe(false);
    }
    expect(parseShareLinkInput(null).ok).toBe(false);
  });

  it('cleans the label to one short line', () => {
    expect(cleanShareLabel('  Dr. Santos,\n cardiology ')).toBe('Dr. Santos, cardiology');
    expect(cleanShareLabel('a'.repeat(200))).toHaveLength(80);
    expect(cleanShareLabel('   ')).toBeUndefined();
    expect(parseShareLinkInput({ duration: '24h', label: 5 }).ok).toBe(false);
  });
});

describe('status', () => {
  it('is revoked, expired or active', () => {
    expect(shareLinkStatus(link(), NOW)).toBe('active');
    expect(shareLinkStatus(link({ expiresAt: NOW }), NOW)).toBe('expired');
    expect(shareLinkStatus(link({ revokedAt: new Date(NOW.getTime() - 1) }), NOW)).toBe('revoked');
  });

  it('views never carry the token hash', () => {
    const view = toShareLinkView({ ...link(), tokenHash: 'secret' } as ShareLinkLean, NOW);
    expect(JSON.stringify(view)).not.toContain('secret');
    expect(view).toMatchObject({ status: 'active', label: 'Dr. Santos, cardiology', accessCount: 0, sharedByFamily: false });
  });
});

describe('createShareLink', () => {
  beforeEach(() => {
    vi.mocked(shareData.insertShareLink).mockImplementation(async (v) => ({
      _id: hexId(),
      patient: v.patientId,
      expiresAt: v.expiresAt,
      revokedAt: null,
      accessCount: 0,
      lastAccessedAt: null,
      createdAt: NOW,
    }));
  });

  it('stores the hash, the session scope and the chosen expiry', async () => {
    vi.mocked(shareData.countLiveShareLinks).mockResolvedValue(0);
    const result = await createShareLink({ patientId: PATIENT, tid: CLINIC_A }, { duration: '30d', label: 'Dr. S' }, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const doc = vi.mocked(shareData.insertShareLink).mock.calls[0][0];
    expect(doc.tokenHash).toBe(hashShareToken(result.token));
    expect(JSON.stringify(doc)).not.toContain(result.token);
    expect(doc.tid).toBe(CLINIC_A);
    expect(doc.label).toBe('Dr. S');
    expect(doc.expiresAt.getTime()).toBe(NOW.getTime() + 30 * DAY);
    expect(doc.sharedById).toBeNull();
    expect(doc.accountId).toBeNull();
  });

  it('records the sharer when made for a family member', async () => {
    vi.mocked(shareData.countLiveShareLinks).mockResolvedValue(0);
    await createShareLink({ patientId: PATIENT, guardianId: PARENT, acc: ACCOUNT }, { duration: '24h' }, NOW);
    const doc = vi.mocked(shareData.insertShareLink).mock.calls[0][0];
    expect(doc.patientId).toBe(PATIENT);
    expect(doc.sharedById).toBe(PARENT);
    expect(doc.accountId).toBe(ACCOUNT);
  });

  it('caps live links per patient', async () => {
    vi.mocked(shareData.countLiveShareLinks).mockResolvedValue(MAX_ACTIVE_SHARE_LINKS);
    expect(await createShareLink({ patientId: PATIENT }, { duration: '24h' }, NOW)).toEqual({ ok: false, reason: 'limit' });
    expect(shareData.insertShareLink).not.toHaveBeenCalled();
    expect(shareData.countLiveShareLinks).toHaveBeenCalledWith(PATIENT, NOW);
  });
});

describe('revokeShareLink', () => {
  it('revokes only the patient’s own link', async () => {
    const row = link({ revokedAt: NOW });
    vi.mocked(shareData.revokeOwnShareLink).mockResolvedValue({ link: row, changed: true });
    expect(await revokeShareLink(PATIENT, row._id, NOW)).toEqual({ link: row, changed: true });
    expect(shareData.revokeOwnShareLink).toHaveBeenCalledWith(PATIENT, row._id, NOW);
  });

  it('is a no-op twice and 404 for someone else’s link', async () => {
    const row = link({ revokedAt: NOW });
    vi.mocked(shareData.revokeOwnShareLink).mockResolvedValueOnce({ link: row, changed: false }).mockResolvedValueOnce(null);
    expect(await revokeShareLink(PATIENT, row._id, NOW)).toEqual({ link: row, changed: false });
    expect(await revokeShareLink(PATIENT, hexId(), NOW)).toBeNull();
    expect(await revokeShareLink(PATIENT, 'nope', NOW)).toBeNull();
    expect(shareData.revokeOwnShareLink).toHaveBeenCalledTimes(2);
  });
});

describe('resolveShareLink', () => {
  const token = generateShareToken();

  it('looks up by hash and refuses revoked and expired links', async () => {
    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValueOnce(null);
    expect(await resolveShareLink(token, NOW)).toEqual({ ok: false, reason: 'invalid' });
    expect(shareData.shareLinkByTokenHash).toHaveBeenCalledWith(hashShareToken(token));

    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValueOnce(link({ revokedAt: NOW }));
    expect(await resolveShareLink(token, NOW)).toEqual({ ok: false, reason: 'revoked' });

    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValueOnce(link({ expiresAt: new Date(NOW.getTime() - 1) }));
    expect(await resolveShareLink(token, NOW)).toEqual({ ok: false, reason: 'expired' });
  });

  it('keeps the clinic scope of the session that shared it', async () => {
    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValueOnce(link({ tid: CLINIC_A }));
    expect(await resolveShareLink(token, NOW)).toMatchObject({ ok: true, patientId: PATIENT, tid: CLINIC_A });
    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValueOnce(link());
    const open = await resolveShareLink(token, NOW);
    expect(open.ok && open.tid).toBeFalsy();
  });

  it('ends a family member’s link once the sharer no longer manages them', async () => {
    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValue(link({ sharedBy: PARENT }));
    vi.mocked(familyAccess).mockResolvedValueOnce(null);
    expect(await resolveShareLink(token, NOW)).toEqual({ ok: false, reason: 'ended' });

    vi.mocked(familyAccess).mockResolvedValueOnce({});
    expect(await resolveShareLink(token, NOW)).toMatchObject({ ok: true });
    expect(familyAccess).toHaveBeenCalledWith(PARENT, PATIENT);
  });

  it('narrows to a staff-made family link’s clinic', async () => {
    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValueOnce(link({ account: ACCOUNT }));
    vi.mocked(accountAccess).mockResolvedValueOnce({ tid: CLINIC_B });
    expect(await resolveShareLink(token, NOW)).toMatchObject({ ok: true, tid: CLINIC_B });

    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValueOnce(link({ account: ACCOUNT, tid: CLINIC_A }));
    vi.mocked(accountAccess).mockResolvedValueOnce({ tid: CLINIC_B });
    expect(await resolveShareLink(token, NOW)).toEqual({ ok: false, reason: 'ended' });
  });
});

describe('audit', () => {
  it('logs creation once per clinic in scope, with the IP', async () => {
    vi.mocked(getPatientRecord).mockResolvedValue({ _id: PATIENT, tenantIds: [CLINIC_A, CLINIC_B] } as any);
    await logShareLinkEvent({
      event: 'created',
      link: link({ tid: CLINIC_A }),
      session: { patientId: PATIENT, email: 'p@x.y' },
      request: new NextRequest('http://localhost/api/patients/me/share-links', { method: 'POST' }),
    });
    expect(createAuditLog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createAuditLog).mock.calls[0][0]).toMatchObject({
      tenantId: CLINIC_A,
      action: 'data_export',
      dataSubject: PATIENT,
      ipAddress: '203.0.113.7',
      isSensitive: true,
    });
  });
});

describe('GET /api/share/:token', () => {
  const open = (token: string) => openShare(new NextRequest(`http://localhost/api/share/${token}`), { params: Promise.resolve({ token }) });

  it('serves the PDF privately, counts the open and audits it per clinic', async () => {
    // The route reads the clock itself; keep the fixture link inside its validity window.
    const row = link({ tid: CLINIC_A, expiresAt: new Date(Date.now() + DAY) });
    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValue(row);
    vi.mocked(renderHealthSummaryPdf).mockResolvedValue({
      pdf: new Uint8Array([37, 80, 68, 70]),
      filename: 'Health-summary.pdf',
      summary: { clinics: [{ tenantId: CLINIC_A, name: 'A', patientCode: null }] } as any,
    });

    const res = await open(generateShareToken());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
    expect(renderHealthSummaryPdf).toHaveBeenCalledWith(PATIENT, CLINIC_A);
    expect(shareData.noteShareLinkOpened).toHaveBeenCalledWith(row._id, expect.any(Date));
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ tenantId: CLINIC_A, action: 'download', ipAddress: '203.0.113.7' }));
  });

  it('410 for a revoked link, without rendering or counting', async () => {
    vi.mocked(shareData.shareLinkByTokenHash).mockResolvedValue(link({ revokedAt: new Date(Date.now() - 1000) }));
    const res = await open(generateShareToken());
    expect(res.status).toBe(410);
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
    expect(renderHealthSummaryPdf).not.toHaveBeenCalled();
    expect(shareData.noteShareLinkOpened).not.toHaveBeenCalled();
  });

  it('404 for an unknown link and 429 when rate limited', async () => {
    expect((await open('not-a-token')).status).toBe(404);
    vi.mocked(consumeRateLimit).mockResolvedValueOnce({ allowed: false } as any);
    expect((await open(generateShareToken())).status).toBe(429);
  });
});
