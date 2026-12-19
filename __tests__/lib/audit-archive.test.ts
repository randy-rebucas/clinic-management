import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { gunzipSync } from 'zlib';

vi.mock('@vercel/blob', () => ({ put: vi.fn(), get: vi.fn(), del: vi.fn() }));
vi.mock('@/lib/data/audit', () => ({
  auditEntriesBetween: vi.fn(),
  oldestAuditEntryBefore: vi.fn(),
  recordAuditArchive: vi.fn(),
  archivesBefore: vi.fn(),
  deleteAuditArchive: vi.fn(),
}));

import { put, get, del } from '@vercel/blob';
import { archivesBefore, auditEntriesBetween, deleteAuditArchive, oldestAuditEntryBefore, recordAuditArchive } from '@/lib/data/audit';
import { archiveAuditLogs, deleteExpiredArchives } from '@/lib/audit-archive';

const DAY = 24 * 60 * 60 * 1000;
const tenantId = '507f1f77bcf86cd799439011';
const now = new Date('2026-10-29T00:00:00Z');

let seq = 0;
const entry = (iso: string) => ({ id: `e${++seq}`, tenantId, action: 'read', resource: 'patient', timestamp: new Date(iso) });

/** Entries come back only for the month asked about. */
function mockMonths(entries: ReturnType<typeof entry>[]) {
  vi.mocked(auditEntriesBetween).mockImplementation((async (_t: string | null, start: Date, end: Date) =>
    entries.filter((e) => e.timestamp >= start && e.timestamp < end)) as any);
  vi.mocked(oldestAuditEntryBefore).mockResolvedValue(entries[0]?.timestamp ?? null);
}

/** The Blob store returns exactly what was uploaded (or `tamper` of it). */
function mockStore(tamper: (body: Buffer) => Buffer = (b) => b) {
  const stored = new Map<string, Buffer>();
  vi.mocked(put).mockImplementation((async (pathname: string, body: Buffer) => {
    const name = pathname.replace('.jsonl.gz', '-abc.jsonl.gz');
    stored.set(name, tamper(body));
    return { pathname: name, url: `https://blob.test/${name}` };
  }) as any);
  vi.mocked(get).mockImplementation((async (pathname: string) => ({
    statusCode: 200,
    stream: new Response(new Uint8Array(stored.get(pathname)!)).body,
  })) as any);
  return stored;
}

describe('archiveAuditLogs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BLOB_READ_WRITE_TOKEN = 'test-token';
    vi.mocked(del).mockResolvedValue(undefined);
    vi.mocked(recordAuditArchive).mockImplementation((async (_a: unknown, ids: string[]) => ids.length) as any);
  });
  afterEach(() => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
  });

  it('archives whole months older than the window and deletes only the archived entries', async () => {
    const june = [entry('2026-06-03T10:00:00Z'), entry('2026-06-28T10:00:00Z')];
    const july = [entry('2026-07-15T10:00:00Z')]; // July isn't over 90 days old as a whole month
    const recent = [entry('2026-08-20T10:00:00Z')];
    mockMonths([...june, ...july, ...recent]);
    const stored = mockStore();

    const result = await archiveAuditLogs(tenantId, 90, now);

    // 90 days before Oct 29 is Jul 31, so whole months before July are archived: June only.
    expect(result).toEqual({ entries: 2, files: 1 });
    const [file] = [...stored.values()];
    expect(gunzipSync(file).toString('utf8').trim().split('\n')).toHaveLength(2);
    expect(recordAuditArchive).toHaveBeenCalledTimes(1);
    const [archive, ids] = vi.mocked(recordAuditArchive).mock.calls[0];
    expect(archive).toMatchObject({ month: '2026-06', entries: 2, tenantId });
    expect([...ids].sort()).toEqual(june.map((e) => e.id).sort());
  });

  it('deletes nothing when the stored file does not match what was written', async () => {
    mockMonths([entry('2026-05-10T10:00:00Z')]);
    mockStore((b) => Buffer.concat([b, Buffer.from('x')]));

    await expect(archiveAuditLogs(tenantId, 90, now)).rejects.toThrow(/Archive check failed/);
    expect(recordAuditArchive).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalled();
  });

  it('does nothing without a Blob store', async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    const result = await archiveAuditLogs(tenantId, 90, now);
    expect(result).toEqual({ entries: 0, files: 0 });
    expect(oldestAuditEntryBefore).not.toHaveBeenCalled();
  });

  it('keeps at least 30 days in the database whatever the policy says', async () => {
    vi.mocked(oldestAuditEntryBefore).mockResolvedValue(null);
    await archiveAuditLogs(tenantId, 1, now);
    const cutoff = vi.mocked(oldestAuditEntryBefore).mock.calls[0][1];
    expect(now.getTime() - cutoff.getTime()).toBeGreaterThanOrEqual(30 * DAY);
  });
});

describe('deleteExpiredArchives', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BLOB_READ_WRITE_TOKEN = 'test-token';
  });
  afterEach(() => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
  });

  it('deletes files whose month is past retention, never less than a year', async () => {
    const old = { id: 'a1', pathname: 'audit-logs/x/2020-01-abc.jsonl.gz' };
    vi.mocked(archivesBefore).mockResolvedValue([old]);

    expect(await deleteExpiredArchives(tenantId, 30, now)).toBe(1);
    const [owner, month] = vi.mocked(archivesBefore).mock.calls[0];
    expect(owner).toBe(tenantId);
    expect(month <= '2025-10').toBe(true); // floor of 365 days, not 30
    expect(del).toHaveBeenCalledWith(old.pathname);
    expect(deleteAuditArchive).toHaveBeenCalledWith('a1');
  });
});
