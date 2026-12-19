import { NextRequest, NextResponse, after } from 'next/server';
import { getOwnPatientAttachment, removeOwnPatientAttachment } from '@/lib/data/patients';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { attachmentResponse, deleteStoredAttachment } from '@/lib/attachment-file';
import { createAuditLog } from '@/lib/audit';

/**
 * Serve one of the patient's files (lib/attachment-file.ts): shown in the tab when the type is
 * safe to render (images, PDF, text), otherwise downloaded (`?download=1` always downloads).
 * Each opening is audit-logged against the patient.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; fileId: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'patients', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const { id, fileId } = await params;
    if (!isValidId(id) || !isValidId(fileId)) return notFound('File');

    const row = await getOwnPatientAttachment(ctx.tenantId, id.toLowerCase(), fileId);
    if (!row?.url) return notFound('File');
    const file = { filename: row.filename, contentType: row.contentType ?? undefined, url: row.url };

    const download = request.nextUrl.searchParams.get('download') === '1';
    after(() => createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: download ? 'download' : 'view',
      resource: 'document',
      resourceId: fileId,
      dataSubject: id,
      isSensitive: true,
      description: `Opened patient file ${file.filename ?? fileId}`,
    }));

    const response = await attachmentResponse(file, { download, origin: request.nextUrl.origin });
    return response ?? notFound('File');
  } catch (error) {
    console.error('Error serving patient file:', error);
    return NextResponse.json({ success: false, error: 'Failed to open the file' }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; fileId: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'patients', 'update');
  if (permissionCheck) return permissionCheck;

  try {
    const { id, fileId } = await params;
    if (!isValidId(id) || !isValidId(fileId)) return notFound('Patient');

    // The removed row carries the url, so the stored copy can be deleted too.
    const removed = await removeOwnPatientAttachment(ctx.tenantId, id.toLowerCase(), fileId);
    if (!removed) return notFound('File');
    await deleteStoredAttachment(removed.url);

    return NextResponse.json({ success: true, data: {} });
  } catch (error: any) {
    console.error('Error deleting file:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete file' },
      { status: 500 }
    );
  }
}
