import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/documents', () => ({
  pendingFileRemovals: vi.fn(),
  setDocumentFileFields: vi.fn(),
  documentsToDelete: vi.fn(),
  storageBreakdown: vi.fn(),
}));
vi.mock('@/lib/document-file', () => ({
  removeDocumentFile: vi.fn(),
  softDeleteDocument: vi.fn(),
}));

import { documentsToDelete, pendingFileRemovals, setDocumentFileFields } from '@/lib/data/documents';
import { removeDocumentFile, softDeleteDocument } from '@/lib/document-file';
import { bulkDeleteFiles, retryPendingFileRemovals } from '@/lib/storage-optimization';

const tenantId = '507f1f77bcf86cd799439011';
const userId = '507f1f77bcf86cd799439012';
const id = (n: number) => `507f1f77bcf86cd7994390${String(n).padStart(2, '0')}`;

beforeEach(() => vi.clearAllMocks());

describe('retryPendingFileRemovals', () => {
  it('only looks at deleted documents whose file is still marked, and never erases a record', async () => {
    const a = { _id: id(21), url: 'removed:', metadata: { cloudinaryPublicId: 'a' } };
    const b = { _id: id(22), url: 'removed:', metadata: { cloudinaryPublicId: 'b' } };
    vi.mocked(pendingFileRemovals).mockResolvedValue([a, b]);
    vi.mocked(removeDocumentFile)
      .mockResolvedValueOnce({ gone: true, fields: { 'metadata.fileRemovedAt': new Date() } })
      .mockResolvedValueOnce({ gone: false, fields: {} });

    const res = await retryPendingFileRemovals(tenantId);

    expect(pendingFileRemovals).toHaveBeenCalledWith(tenantId, 500);
    expect(res).toMatchObject({ filesRemoved: 1, filesPending: 1, success: false });
    expect(setDocumentFileFields).toHaveBeenCalledTimes(1);
    expect(vi.mocked(setDocumentFileFields).mock.calls[0][0]).toBe(a._id);
  });

  it('changes nothing on a dry run', async () => {
    vi.mocked(pendingFileRemovals).mockResolvedValue([{ _id: id(23), url: 'removed:', metadata: null }]);
    const res = await retryPendingFileRemovals(tenantId, { dryRun: true });
    expect(res.filesPending).toBe(1);
    expect(removeDocumentFile).not.toHaveBeenCalled();
    expect(setDocumentFileFields).not.toHaveBeenCalled();
  });
});

describe('bulkDeleteFiles', () => {
  it('soft-deletes each of the clinic’s documents and reports a file left behind', async () => {
    const doc = { _id: id(31), url: 'https://res.cloudinary.com/x', size: 2048, documentCode: 'DOC-1', patient: null, metadata: { cloudinaryPublicId: 'x' } };
    vi.mocked(documentsToDelete).mockResolvedValue([doc]);
    vi.mocked(softDeleteDocument).mockResolvedValue({ deleted: { _id: doc._id, status: 'deleted' }, fileGone: false });

    const res = await bulkDeleteFiles(tenantId, [doc._id], userId);

    expect(documentsToDelete).toHaveBeenCalledWith(tenantId, [doc._id]);
    expect(vi.mocked(softDeleteDocument).mock.calls[0][0]).toEqual({ tenantId, id: doc._id });
    expect(res).toMatchObject({ deletedDocuments: 1, filesPending: 1, freedBytes: 2048 });
    expect(res.deleted).toEqual([{ _id: doc._id, documentCode: 'DOC-1', patient: undefined, size: 2048 }]);
  });
});
