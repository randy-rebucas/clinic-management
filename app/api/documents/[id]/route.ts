import { NextRequest, NextResponse, after } from 'next/server';
import { visitExists } from '@/lib/data/visits';
import { labExists } from '@/lib/data/lab-results';
import { invoiceExists } from '@/lib/data/invoices';
import { clinicPatientExists } from '@/lib/data/patients';
import { clinicAppointmentExists, documentEditColumns, getDocumentDetail, getDocumentRow, updateDocument, documentFields } from '@/lib/data/documents';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { updateDocumentSchema } from '@/lib/document-schema';
import { softDeleteDocument, withStreamUrls } from '@/lib/document-file';
import { createAuditLog } from '@/lib/audit';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'documents', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Document');

    // The file itself is never sent here (inline files are whole data URLs); it streams from
    // /stream, which records who opened it.
    const document = await getDocumentDetail(ctx.tenantId, id);
    if (!document) return notFound('Document');

    return NextResponse.json({ success: true, data: withStreamUrls(document) });
  } catch (error: any) {
    console.error('Error fetching document:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch document' },
      { status: 500 }
    );
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'documents', 'update');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Document');

    const parsed = await parseBody(request, updateDocumentSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    // Linked records must belong to this clinic.
    const refChecks: Array<[unknown, () => Promise<unknown>]> = [
      [body.patient, () => clinicPatientExists(tenantId, String(body.patient))],
      [body.visit, () => visitExists(tenantId, String(body.visit))],
      [body.appointment, () => clinicAppointmentExists(tenantId, String(body.appointment))],
      [body.labResult, () => labExists(tenantId, String(body.labResult))],
      [body.invoice, () => invoiceExists(tenantId, String(body.invoice))],
    ];
    for (const [value, check] of refChecks) {
      if (value && !(await check())) {
        return NextResponse.json({ success: false, error: 'Linked record not found' }, { status: 400 });
      }
    }

    const values = documentEditColumns(body);
    // A certificate's "valid until" is the document's expiry, so expiry alerts follow an edit.
    if (body.medicalCertificate && body.expiryDate === undefined) {
      if (body.medicalCertificate.validUntil) values.expiryDate = new Date(body.medicalCertificate.validUntil);
      else if (body.medicalCertificate.validUntil === null) values.expiryDate = null;
    }
    // Moving a document to another patient drops a visit that belonged to the old one.
    if (body.patient !== undefined && body.visit === undefined) {
      const current = await getDocumentRow(tenantId, id);
      if (current && String(current.patientId ?? '') !== String(body.patient ?? '').toLowerCase()) values.visitId = null;
    }

    const document = await updateDocument(tenantId, id, values, session.userId);
    if (!document) return notFound('Document');

    after(() => createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId,
      action: 'update',
      resource: 'document',
      resourceId: id,
      dataSubject: document.patient?._id,
      changes: Object.keys(body).map((field) => ({ field, newValue: field === 'notes' || field === 'description' ? '(changed)' : (body as Record<string, unknown>)[field] })),
      description: `Updated document ${document.documentCode}`,
    }));

    return NextResponse.json({ success: true, data: withStreamUrls(document) });
  } catch (error: any) {
    console.error('Error updating document:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update document' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Soft delete; default staff roles only hold read/write/update on documents.
  const permissionCheck = await requirePermission(session, 'documents', 'update');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Document');

    const row = await getDocumentRow(tenantId, id);
    if (!row) return notFound('Document');
    const document = documentFields(row);

    // The record stays for the audit trail, but the file goes. A Cloudinary file that can't be
    // removed now stays marked on the record, and storage cleanup tries it again.
    const { deleted: deletedDocument } = await softDeleteDocument({ tenantId, id }, row, session.userId);

    after(() => createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId,
      action: 'delete',
      resource: 'document',
      resourceId: id,
      dataSubject: document.patient,
      isSensitive: Boolean(document.patient),
      description: `Deleted document ${document.documentCode} and its file`,
    }));

    return NextResponse.json({ success: true, data: deletedDocument });
  } catch (error: any) {
    console.error('Error deleting document:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete document' },
      { status: 500 }
    );
  }
}
