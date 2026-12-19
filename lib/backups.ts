/**
 * In-app backups: what /admin/backups shows and the limits the backups API works within.
 * Shared by the API routes and the page.
 */

/**
 * A backup is one row (jsonb) and is downloaded through one function response, gzipped; this
 * cap keeps both comfortable. (It was set under MongoDB's 16 MB document limit.)
 */
export const MAX_BACKUP_BYTES = 12 * 1024 * 1024;

/**
 * Backups a clinic may keep. They share the database with the records and the free tier's 512 MB,
 * so a new one is refused at this count. Old ones are never removed for the clinic: a backup can
 * be the only copy of something, so deleting one is an administrator's decision.
 */
export const MAX_BACKUPS_PER_CLINIC = 3;

/** From 80% of the limit the page warns that in-app backups will soon stop working. */
export const NEAR_BACKUP_LIMIT = 0.8;

/** No backup for this long reads as overdue. */
export const BACKUP_STALE_DAYS = 30;

// What a backup holds, and the credential columns it leaves out, are in lib/data/backups.ts.

/**
 * Table names in words, for "120 patients · 340 visits". Postgres table names (backups from
 * version 3.0) and the Mongo collection names of older backups.
 */
const COLLECTION_WORDS: Record<string, [string, string]> = {
  patients: ['patient', 'patients'],
  visits: ['visit', 'visits'],
  appointments: ['appointment', 'appointments'],
  prescriptions: ['prescription', 'prescriptions'],
  lab_results: ['lab result', 'lab results'],
  labresults: ['lab result', 'lab results'],
  invoices: ['invoice', 'invoices'],
  documents: ['document', 'documents'],
  users: ['account', 'accounts'],
  doctors: ['doctor', 'doctors'],
  inventory_items: ['stock item', 'stock items'],
  inventoryitems: ['stock item', 'stock items'],
  medicines: ['medicine', 'medicines'],
  services: ['service', 'services'],
  referrals: ['referral', 'referrals'],
  memberships: ['membership', 'memberships'],
  audit_logs: ['audit entry', 'audit entries'],
  auditlogs: ['audit entry', 'audit entries'],
  notifications: ['notification', 'notifications'],
  queues: ['queue entry', 'queue entries'],
};

export function collectionWords(name: string, n: number): string {
  const words = COLLECTION_WORDS[name];
  const label = words ? words[n === 1 ? 0 : 1] : name;
  return `${n.toLocaleString('en-US')} ${label}`;
}

/** The kinds of record people look for first, in this order. */
export const HEADLINE_COLLECTIONS = ['patients', 'visits', 'appointments', 'invoices', 'prescriptions', 'lab_results', 'labresults'];

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface BackupRow {
  _id: string;
  label: string | null;
  status: 'pending' | 'completed' | 'failed' | 'restoring';
  createdAt: string;
  createdBy: { _id: string | null; name: string | null; email: string | null };
  collections: string[];
  counts: Record<string, number> | null;
  totalDocuments: number;
  sizeBytes: number;
  errorMessage: string | null;
}

export interface BackupSummary {
  total: number;
  storedBytes: number;
  last: { at: string; sizeBytes: number } | null;
}
