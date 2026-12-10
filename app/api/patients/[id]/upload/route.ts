import { NextRequest, NextResponse } from 'next/server';
import { addPatientAttachment, attachmentDoc, patientAttachmentBytes, patientContacts } from '@/lib/data/patients';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { validateUpload } from '@/lib/upload-validation';
import { AttachmentStoreError, storeAttachment } from '@/lib/attachment-file';
import { logPatientChange } from '../../_lib/patient-audit';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'patients', 'update');
  if (permissionCheck) return permissionCheck;

  try {
    const { id: rawId } = await params;
    if (!isValidId(rawId)) return notFound('Patient');
    const id = rawId.toLowerCase();

    const formData = await request.formData();
    const file = formData.get('file');
    const notes = formData.get('notes');

    const check = await validateUpload(file instanceof File ? file : null);
    if (!check.ok) {
      return NextResponse.json({ success: false, error: check.error }, { status: check.status });
    }

    const [exists] = await patientContacts([id], { tenantId });
    if (!exists) return notFound('Patient');

    const { checkStorageLimit } = await import('@/lib/storage-tracking');
    const storageCheck = await checkStorageLimit(tenantId, check.buffer.length);
    if (!storageCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: storageCheck.reason || 'Storage limit exceeded',
          storageUsage: storageCheck.currentUsage,
        },
        { status: 403 }
      );
    }

    const url = await storeAttachment(check, {
      tenantId,
      kind: 'patient',
      usedBytes: () => patientAttachmentBytes(id),
    });
    const row = await addPatientAttachment(tenantId, id, {
      filename: check.filename,
      contentType: check.contentType,
      size: check.buffer.length,
      url,
      notes: typeof notes === 'string' && notes ? notes.slice(0, 2000) : undefined,
      uploadedById: session.userId,
    });
    if (!row) return notFound('Patient');

    // Only the new file's details go back: the record holds other clinics' files too.
    const { url: _stored, ...added } = attachmentDoc(row);
    await logPatientChange(ctx, request, {
      action: 'update',
      patientId: id,
      description: `Attached a file: ${check.filename}`,
      metadata: { fileId: added._id ? String(added._id) : undefined, contentType: check.contentType, size: check.buffer.length },
    });
    return NextResponse.json({ success: true, data: added });
  } catch (error: any) {
    if (error instanceof AttachmentStoreError) {
      return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    }
    console.error('Error uploading file:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to upload file' },
      { status: 500 }
    );
  }
}
