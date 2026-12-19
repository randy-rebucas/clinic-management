import { NextRequest, NextResponse, after } from 'next/server';
import { patientDocument } from '@/lib/data/patient-app-records';
import logger from '@/lib/logger';
import { createAuditLog } from '@/lib/audit';
import { fileUpstreamResponse, loadDocumentFile } from '@/lib/document-file';
import { fileResponseHeaders } from '@/lib/upload-validation';
import { ownedRecordContext, isOwnedRecordError, recordNotFound } from '../../_lib/owned-record';

/**
 * GET /api/patients/me/documents/[id][?download=true]
 * The file of one of the authenticated patient's documents (same visibility as the list:
 * active and not confidential). Served inline unless `download=true`.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const ctx = await ownedRecordContext(request, id, 'Document', 'documents');
    if (isOwnedRecordError(ctx)) return ctx;

    // Same visibility as the list: active and not confidential.
    const document = await patientDocument(ctx.scope, ctx.id);
    if (!document) return recordNotFound('Document');

    const file = await loadDocumentFile(document);
    if (!file) {
      return NextResponse.json({ success: false, error: 'File not available' }, { status: 404 });
    }

    after(() => createAuditLog({
      userEmail: ctx.patient.email ?? undefined,
      userRole: 'patient',
      tenantId: document.tenantId?.toString(),
      action: 'download',
      resource: 'document',
      resourceId: document._id,
      dataSubject: document.patient,
      isSensitive: true,
      description: `Patient downloaded own document ${document.documentCode ?? id}`,
    }));

    return new NextResponse(file.body, {
      headers: fileResponseHeaders(file.contentType, document.originalFilename || document.filename, {
        download: request.nextUrl.searchParams.get('download') === 'true',
        size: file.size,
      }),
    });
  } catch (error) {
    const upstream = fileUpstreamResponse(error);
    if (upstream) return upstream;
    logger.error('Error fetching patient document file', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to fetch document' }, { status: 500 });
  }
}
