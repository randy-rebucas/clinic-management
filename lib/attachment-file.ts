import 'server-only';
import { NextResponse } from 'next/server';
import type { Model } from 'mongoose';
import {
  deleteFromCloudinary,
  fetchCloudinaryAsset,
  isCloudinaryConfigured,
  ownedUploadOptions,
  parseCloudinaryUrl,
  uploadToCloudinary,
  type AssetType,
} from '@/lib/cloudinary';
import { getTenantSubdomain } from '@/lib/tenant';
import { INLINE_SAFE_TYPES } from '@/lib/upload-validation';

/**
 * Files attached to patients, visits and lab results.
 *
 * With Cloudinary configured they are stored there as authenticated (non-public) assets and the
 * record keeps only the delivery URL, which is useless without a signature. Without it (local
 * setups) they stay inline as data URLs, up to INLINE_BUDGET_BYTES per record so the parent
 * document stays under MongoDB's 16 MB limit. Either way the bytes reach the browser only through
 * the app's own file routes, via attachmentResponse().
 */

/** Inline files one record may hold: base64 adds a third, and the record needs room for itself. */
export const INLINE_BUDGET_BYTES = 10 * 1024 * 1024;

export type AttachmentKind = 'patient' | 'visit' | 'lab-result';

/** The storage folder each kind of attachment goes into (lib/cloudinary.ts folder layout). */
export const ATTACHMENT_ASSET_TYPE: Record<AttachmentKind, AssetType> = {
  patient: 'patient-files',
  visit: 'visit-files',
  'lab-result': 'lab-result-files',
};

export class AttachmentStoreError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/**
 * Store an uploaded file and return the `url` to save on the attachment. `usedBytes` gives the
 * bytes the record's files already take, used to check inline room when Cloudinary is not
 * configured.
 */
export async function storeAttachment(
  file: { buffer: Buffer; contentType: string; filename: string },
  opts: { tenantId: string; kind: AttachmentKind; usedBytes: () => Promise<number> }
): Promise<string> {
  if (isCloudinaryConfigured()) {
    const tenantSlug = await getTenantSubdomain(opts.tenantId);
    const result = await uploadToCloudinary(file.buffer, {
      // Clinic and kind only: patient identifiers stay out of folder names, which show in URLs.
      ...ownedUploadOptions({ tenantId: opts.tenantId, tenantSlug }, ATTACHMENT_ASSET_TYPE[opts.kind]),
      resourceType: file.contentType.startsWith('image/') ? 'image' : 'raw',
      deliveryType: 'authenticated',
    });
    if (!result.success || !result.data) throw new AttachmentStoreError('The file could not be stored. Try again.', 502);
    return result.data.secure_url;
  }

  if ((await opts.usedBytes()) + file.buffer.length > INLINE_BUDGET_BYTES) {
    throw new AttachmentStoreError(
      'This record has no room for more files. Ask your administrator to set up file storage (Cloudinary).',
      413
    );
  }
  return `data:${file.contentType};base64,${file.buffer.toString('base64')}`;
}

/** Bytes of the `attachments` on a Mongo record (visits and lab results, until they move to Postgres). */
export async function mongoAttachmentBytes(model: Model<any>, filter: Record<string, unknown>): Promise<number> {
  const [used] = await model.aggregate([
    { $match: filter },
    { $project: { bytes: { $sum: { $map: { input: { $ifNull: ['$attachments', []] }, as: 'a', in: { $ifNull: ['$$a.size', 0] } } } } } },
  ]);
  return used?.bytes ?? 0;
}

/** Remove a stored file from Cloudinary (inline files go with their record). Never throws. */
export async function deleteStoredAttachment(url: string | undefined | null): Promise<void> {
  const ref = parseCloudinaryUrl(url);
  if (!ref) return;
  const result = await deleteFromCloudinary(ref.publicId, { resourceType: ref.resourceType, deliveryType: ref.deliveryType }).catch(
    () => ({ success: false })
  );
  if (!result.success) console.error(`Attachment file not removed from Cloudinary: ${ref.publicId}`);
}

/**
 * The file as an HTTP response: shown in the tab when the type is safe to render (images, PDF,
 * text), otherwise downloaded (`download` always downloads). Null when the file can't be found.
 */
export async function attachmentResponse(
  file: { filename?: string; contentType?: string; url?: string },
  opts: { download: boolean; origin: string }
): Promise<NextResponse | null> {
  const { download } = opts;
  const url = file.url ?? '';
  let body: BodyInit;
  let size: number | undefined;
  let type: string;

  const inline = /^data:([^;,]+);base64,([\s\S]*)$/.exec(url);
  if (inline) {
    type = inline[1].toLowerCase();
    const bytes = new Uint8Array(Buffer.from(inline[2], 'base64'));
    body = bytes;
    size = bytes.length;
  } else if (url.startsWith('/api/documents/') && /^\/api\/documents\/[a-f0-9]{24}\/stream$/.test(url)) {
    // Moved to a Document by scripts/migrate-cloudinary-private.ts; that route checks access itself.
    return NextResponse.redirect(new URL(url, opts.origin));
  } else {
    const ref = parseCloudinaryUrl(url);
    if (!ref) return null;
    // Streamed through as it arrives, not read into memory first.
    const result = await fetchCloudinaryAsset(ref);
    // Cloudinary failing to serve a file that should be there is a 502, not "not found".
    if (!result.ok) {
      return result.reason === 'upstream'
        ? NextResponse.json({ success: false, code: 'FILE_STORE_UNAVAILABLE', error: 'The file couldn’t be loaded right now. Please try again.' }, { status: 502 })
        : null;
    }
    const fetched = result.file;
    // The type recorded at upload (validated then) wins over whatever the CDN reports.
    type = (file.contentType || fetched.contentType).toLowerCase();
    body = fetched.body;
    size = fetched.size;
  }

  const showInline = !download && INLINE_SAFE_TYPES.has(type);
  const name = (file.filename || 'file').replace(/["\r\n]/g, '');
  return new NextResponse(body, {
    headers: {
      ...(size !== undefined ? { 'Content-Length': String(size) } : {}),
      'Content-Type': showInline ? type : 'application/octet-stream',
      'Content-Disposition': `${showInline ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'X-Content-Type-Options': 'nosniff',
      // Browsers refuse to show a PDF in a sandboxed document, so only other types get the sandbox.
      ...(type === 'application/pdf' ? {} : { 'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'" }),
      'Cache-Control': 'private, no-store',
    },
  });
}
