/**
 * Storage maintenance: retrying file removals that failed, bulk delete, and analytics.
 *
 * Nothing here erases a document record. Deleting a document always goes through
 * softDeleteDocument (lib/document-file.ts): the record stays for the audit trail and medical
 * record retention, and only its file goes.
 */

import { removeDocumentFile, softDeleteDocument } from '@/lib/document-file';
import { documentsToDelete, pendingFileRemovals, setDocumentFileFields, storageBreakdown } from '@/lib/data/documents';

export interface StorageCleanupResult {
  success: boolean;
  /** Documents moved to deleted (bulk delete only). */
  deletedDocuments: number;
  /** Stored files removed from Cloudinary. */
  filesRemoved: number;
  /** Files that could not be removed yet; they stay marked and the next cleanup tries again. */
  filesPending: number;
  /** Bytes of active documents moved to deleted (bulk delete only). */
  freedBytes: number;
  freedGB: number;
  /** Deleted documents, for the audit log. */
  deleted: { _id: string; documentCode?: string; patient?: string; size: number }[];
  errors: string[];
}

export interface StorageAnalytics {
  totalFiles: number;
  totalBytes: number;
  totalGB: number;
  byType: {
    documents: { count: number; bytes: number };
    patientAttachments: { count: number; bytes: number };
    visitAttachments: { count: number; bytes: number };
    labResultAttachments: { count: number; bytes: number };
  };
  byAge: {
    recent: { count: number; bytes: number }; // < 30 days
    old: { count: number; bytes: number }; // 30-90 days
    veryOld: { count: number; bytes: number }; // > 90 days
  };
  byStatus: {
    active: { count: number; bytes: number };
    archived: { count: number; bytes: number };
    deleted: { count: number; bytes: number };
  };
}

const toGB = (bytes: number) => Math.round((bytes / (1024 * 1024 * 1024)) * 100) / 100;

/**
 * Remove the Cloudinary files of deleted documents whose removal failed when they were deleted
 * (or that were deleted before removals were recorded). Records are left in place.
 */
export async function retryPendingFileRemovals(
  tenantId: string | { toString(): string },
  options: { dryRun?: boolean; limit?: number } = {}
): Promise<StorageCleanupResult> {
  const { dryRun = false, limit = 500 } = options;
  const result: StorageCleanupResult = {
    success: true, deletedDocuments: 0, filesRemoved: 0, filesPending: 0, freedBytes: 0, freedGB: 0, deleted: [], errors: [],
  };
  try {
    const pending = await pendingFileRemovals(String(tenantId), limit);

    for (const doc of pending) {
      if (dryRun) {
        result.filesPending++;
        continue;
      }
      const { gone, fields } = await removeDocumentFile({ url: doc.url, metadata: doc.metadata ?? undefined });
      if (gone) {
        await setDocumentFileFields(doc._id, fields);
        result.filesRemoved++;
      } else {
        result.filesPending++;
        result.errors.push(`File of document ${doc._id} could not be removed`);
      }
    }
    result.success = result.errors.length === 0;
    return result;
  } catch (error) {
    console.error('Error retrying file removals:', error);
    return { ...result, success: false, errors: ['Storage cleanup failed'] };
  }
}

/** Delete documents by id: each record is kept as deleted and its file removed, as on the document page. */
export async function bulkDeleteFiles(
  tenantId: string | { toString(): string },
  documentIds: string[],
  userId: string
): Promise<StorageCleanupResult> {
  const result: StorageCleanupResult = {
    success: true, deletedDocuments: 0, filesRemoved: 0, filesPending: 0, freedBytes: 0, freedGB: 0, deleted: [], errors: [],
  };
  try {
    const documents = await documentsToDelete(String(tenantId), documentIds);

    for (const doc of documents) {
      try {
        const hadFile = Boolean(doc.metadata?.cloudinaryPublicId) || /res\.cloudinary\.com/.test(doc.url ?? '');
        const { deleted, fileGone } = await softDeleteDocument({ tenantId: String(tenantId), id: doc._id }, doc, userId);
        if (!deleted) continue;
        result.deletedDocuments++;
        result.freedBytes += doc.size || 0;
        if (hadFile && fileGone) result.filesRemoved++;
        if (!fileGone) {
          result.filesPending++;
          result.errors.push(`File of document ${doc._id} could not be removed`);
        }
        result.deleted.push({ _id: String(doc._id), documentCode: doc.documentCode ?? undefined, patient: doc.patient ? String(doc.patient) : undefined, size: doc.size || 0 });
      } catch (error) {
        console.error(`Error deleting document ${doc._id}:`, error);
        result.errors.push(`Error deleting document ${doc._id}`);
      }
    }
    result.freedGB = toGB(result.freedBytes);
    result.success = result.errors.length === 0;
    return result;
  } catch (error) {
    console.error('Error bulk deleting files:', error);
    return { ...result, success: false, errors: ['Storage cleanup failed'] };
  }
}


/** Files and bytes by kind, and documents by upload age and status. */
export async function getStorageAnalytics(tenantId: string | { toString(): string }): Promise<StorageAnalytics> {
  const b = await storageBreakdown(String(tenantId), new Date());
  const kinds = [b.documents, b.patientAttachments, b.visitAttachments, b.labResultAttachments];
  const totalBytes = kinds.reduce((sum, k) => sum + k.bytes, 0);
  return {
    totalFiles: kinds.reduce((sum, k) => sum + k.count, 0),
    totalBytes,
    totalGB: toGB(totalBytes),
    byType: {
      documents: b.documents,
      patientAttachments: b.patientAttachments,
      visitAttachments: b.visitAttachments,
      labResultAttachments: b.labResultAttachments,
    },
    byAge: b.byAge,
    byStatus: b.byStatus,
  };
}
