/**
 * Moves old audit log entries out of the database into private Vercel Blob files, and deletes
 * those files once they are past retention. Run weekly by the data-retention cron.
 *
 * One file per clinic per calendar month (UTC): gzipped JSON lines, one audit_logs row per line
 * (camelCase fields, ids as 24-hex strings, times as ISO-8601 strings). Files written before the
 * move to Postgres hold canonical Extended JSON instead. Entries leave the database only after
 * the uploaded file has been downloaded again and matched (checksum and entry count), and only
 * the entries that are in that file, in the same transaction that records the file. Files are
 * never overwritten.
 */

import { createHash } from 'crypto';
import { gunzipSync, gzipSync } from 'zlib';
import { del, get, put } from '@vercel/blob';
import { archivesBefore, auditEntriesBetween, deleteAuditArchive, oldestAuditEntryBefore, recordAuditArchive } from '@/lib/data/audit';

/** How long entries stay searchable in the app, and how long archive files are kept. */
export const AUDIT_ARCHIVE_DEFAULTS = { keepInDatabaseDays: 90, keepArchiveDays: 5 * 365 + 1 };
/** Floors that caller-supplied policies cannot go below. */
export const MIN_KEEP_IN_DATABASE_DAYS = 30;
export const MIN_KEEP_ARCHIVE_DAYS = 365;
/** Months archived per clinic per run; a backlog is worked off over several weekly runs. */
const MAX_MONTHS_PER_RUN = 12;
const DAY_MS = 24 * 60 * 60 * 1000;

/** True when the app can reach a Blob store (OIDC on Vercel, or a read-write token elsewhere). */
export function isArchiveStorageConfigured(): boolean {
  return Boolean(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN);
}

const monthKey = (d: Date) => d.toISOString().slice(0, 7);
const startOfMonthUtc = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const nextMonthUtc = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
/** A clinic id, or null for platform entries (no clinic). */
type Owner = string | { toString(): string } | null;
const ownerId = (tenantId: Owner) => (tenantId == null ? null : String(tenantId));

async function readBlob(pathname: string): Promise<Buffer | null> {
  const result = await get(pathname, { access: 'private', useCache: false });
  if (!result || result.statusCode !== 200 || !result.stream) return null;
  return Buffer.from(await new Response(result.stream).arrayBuffer());
}

/** Archive one month; returns the number of entries moved out of the database. */
async function archiveMonth(tenantId: string | null, monthStart: Date): Promise<number> {
  const docs = await auditEntriesBetween(tenantId, monthStart, nextMonthUtc(monthStart));
  if (!docs.length) return 0;

  const body = gzipSync(Buffer.from(docs.map((d) => JSON.stringify(d)).join('\n') + '\n'));
  const checksum = sha256(body);
  const month = monthKey(monthStart);
  const blob = await put(`audit-logs/${tenantId ? String(tenantId) : 'platform'}/${month}.jsonl.gz`, body, {
    access: 'private',
    contentType: 'application/gzip',
    addRandomSuffix: true,
  });

  // Read it back before anything leaves the database.
  const stored = await readBlob(blob.pathname);
  let intact = false;
  if (stored && sha256(stored) === checksum) {
    try {
      intact = gunzipSync(stored).toString('utf8').split('\n').filter(Boolean).length === docs.length;
    } catch {
      intact = false;
    }
  }
  if (!intact) {
    await del(blob.pathname).catch(() => undefined);
    throw new Error(`Archive check failed for ${month}: the stored file does not match what was written`);
  }

  // The file's record and the removal of exactly its entries commit together.
  return recordAuditArchive(
    {
      tenantId,
      month,
      pathname: blob.pathname,
      url: blob.url,
      entries: docs.length,
      bytes: body.length,
      sha256: checksum,
      firstAt: docs[0].timestamp,
      lastAt: docs[docs.length - 1].timestamp,
    },
    docs.map((d) => d.id)
  );
}

/**
 * Move a clinic's audit entries older than `keepInDatabaseDays` (rounded down to whole calendar
 * months, so the newest months stay complete in the app) into archive files.
 * Pass null for platform entries that belong to no clinic.
 */
export async function archiveAuditLogs(
  tenantId: Owner,
  keepInDatabaseDays: number = AUDIT_ARCHIVE_DEFAULTS.keepInDatabaseDays,
  now: Date = new Date()
): Promise<{ entries: number; files: number }> {
  if (!isArchiveStorageConfigured()) return { entries: 0, files: 0 };
  const owner = ownerId(tenantId);

  const days = Math.max(MIN_KEEP_IN_DATABASE_DAYS, keepInDatabaseDays);
  const cutoff = startOfMonthUtc(new Date(now.getTime() - days * DAY_MS));
  const oldest = await oldestAuditEntryBefore(owner, cutoff);
  if (!oldest) return { entries: 0, files: 0 };

  let entries = 0;
  let files = 0;
  let month = startOfMonthUtc(oldest);
  for (let i = 0; i < MAX_MONTHS_PER_RUN && month < cutoff; i++, month = nextMonthUtc(month)) {
    const moved = await archiveMonth(owner, month);
    if (moved) {
      entries += moved;
      files++;
    }
  }
  return { entries, files };
}

/** Delete archive files whose month ended more than `keepArchiveDays` ago. Returns files deleted. */
export async function deleteExpiredArchives(
  tenantId: Owner,
  keepArchiveDays: number = AUDIT_ARCHIVE_DEFAULTS.keepArchiveDays,
  now: Date = new Date()
): Promise<number> {
  if (!isArchiveStorageConfigured()) return 0;

  const days = Math.max(MIN_KEEP_ARCHIVE_DAYS, keepArchiveDays);
  // A month is expired once its last day is past the retention period.
  const lastExpiredMonth = monthKey(startOfMonthUtc(new Date(now.getTime() - days * DAY_MS)));
  const expired = await archivesBefore(ownerId(tenantId), lastExpiredMonth);
  for (const archive of expired) {
    await del(archive.pathname);
    await deleteAuditArchive(archive.id);
  }
  return expired.length;
}

/** The gzipped file for download, or null when it can't be found. */
export async function readAuditArchive(archive: { pathname: string }): Promise<Buffer | null> {
  return readBlob(archive.pathname);
}
