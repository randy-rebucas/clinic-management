import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import { visitExists } from '@/lib/data/visits';
import { clinicPatientExists } from '@/lib/data/patients';
import { createDocument, documentAnswer, listDocuments, type DocumentFilters, type NewDocument } from '@/lib/data/documents';
import { requirePermission } from '@/app/lib/auth-helpers';
import { getDocumentType, inferDocumentCategory } from '@/lib/document-utils';
import { uploadDocumentToCloudinary, isCloudinaryConfigured } from '@/lib/cloudinary';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { validateUpload, DOCUMENT_UPLOAD_TYPES } from '@/lib/upload-validation';
import { withStreamUrls } from '@/lib/document-file';
import {
  DOCUMENT_CATEGORIES,
  referralMetaSchema,
  imagingMetaSchema,
  medicalCertificateMetaSchema,
  labResultMetaSchema,
} from '@/lib/document-schema';
import { createAuditLog } from '@/lib/audit';
import { EXPIRING_DAYS } from '@/lib/documents';
import { getTenantSubdomain } from '@/lib/tenant';
import { stripNul } from '@/lib/api/validate';

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Documents have their own permission. This used to check patients:read, which let medical
  // representatives (who may read patients) list every patient's files.
  const permissionCheck = await requirePermission(session, 'documents', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const patientId = searchParams.get('patientId');
    const category = searchParams.get('category');
    const documentType = searchParams.get('documentType');
    const status = searchParams.get('status') || 'active';
    const visitId = searchParams.get('visitId');
    const pageParam = searchParams.get('page');
    const paged = pageParam !== null;
    const page = Math.max(1, parseInt(pageParam || '1', 10) || 1);
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || (paged ? '25' : '50'), 10) || 50, 1), 200);

    if ((patientId && !isValidId(patientId)) || (visitId && !isValidId(visitId))) return NextResponse.json({ success: true, data: [], total: 0 });
    const filters: DocumentFilters = {
      status: status === 'all' ? 'all' : status === 'archived' ? 'archived' : 'active',
      patientId: patientId || undefined,
      visitId: visitId || undefined,
      category: category && (DOCUMENT_CATEGORIES as readonly string[]).includes(category) ? category : undefined,
      documentType: documentType ? String(documentType).slice(0, 20) : undefined,
      unfiled: searchParams.get('filed') === 'none',
      confidential: searchParams.get('confidential') === '1',
      expiringBy: searchParams.get('expiring') === '1' ? new Date(Date.now() + EXPIRING_DAYS * 86400000) : undefined,
      search: searchParams.get('search')?.trim().slice(0, 100),
    };

    const { rows: documents, total } = await listDocuments(tenantId, filters, { offset: paged ? (page - 1) * limit : 0, limit });

    return NextResponse.json({
      success: true,
      data: documents.map((d) => withStreamUrls(d)),
      total,
      ...(paged ? { pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } } : {}),
    });
  } catch (error: any) {
    console.error('Error fetching documents:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch documents' },
      { status: 500 }
    );
  }
}

function parseJsonField<T extends z.ZodType>(raw: FormDataEntryValue | null, schema: T): z.infer<T> | null | 'invalid' {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const result = schema.safeParse(stripNul(JSON.parse(raw)));
    return result.success ? result.data : 'invalid';
  } catch {
    return 'invalid';
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'documents', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const formData = await request.formData();
    const str = (key: string, max = 500) => {
      const v = formData.get(key);
      return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
    };
    const file = formData.get('file');
    const category = str('category', 50);
    const patientId = str('patientId', 24);
    const visitId = str('visitId', 24);
    const title = str('title', 300);
    const description = str('description', 5000);
    const tagsRaw = str('tags', 2000);
    const notes = str('notes', 5000);
    const scanned = formData.get('scanned') === 'true';
    // Staff only: kept out of the patient's portal (which shows their other documents).
    const isConfidential = formData.get('confidential') === 'true';
    const expiryRaw = str('expiryDate', 40);
    const expiryDate = expiryRaw && !Number.isNaN(Date.parse(expiryRaw)) ? new Date(expiryRaw) : undefined;

    if (category && !(DOCUMENT_CATEGORIES as readonly string[]).includes(category)) {
      return NextResponse.json({ success: false, error: 'Invalid category' }, { status: 400 });
    }

    const referralData = parseJsonField(formData.get('referralData'), referralMetaSchema);
    const imagingData = parseJsonField(formData.get('imagingData'), imagingMetaSchema);
    const medicalCertificateData = parseJsonField(formData.get('medicalCertificateData'), medicalCertificateMetaSchema);
    const labResultData = parseJsonField(formData.get('labResultData'), labResultMetaSchema);
    if ([referralData, imagingData, medicalCertificateData, labResultData].includes('invalid')) {
      return NextResponse.json({ success: false, error: 'Invalid document metadata' }, { status: 400 });
    }

    const useCloudinary = isCloudinaryConfigured();
    const check = await validateUpload(file instanceof File ? file : null, { allowed: DOCUMENT_UPLOAD_TYPES });
    if (!check.ok) {
      return NextResponse.json({ success: false, error: check.error }, { status: check.status });
    }

    if (patientId) {
      if (!isValidId(patientId) || !(await clinicPatientExists(tenantId, patientId))) {
        return NextResponse.json(
          { success: false, error: 'Invalid patient selected. Please select a patient from this clinic.' },
          { status: 400 }
        );
      }
    }
    if (visitId) {
      // The visit must be this clinic's, and the chosen patient's.
      if (!isValidId(visitId) || !(await visitExists(tenantId, visitId, patientId ? { patientId: String(patientId) } : {}))) {
        return NextResponse.json({ success: false, error: 'That visit isn’t one of this patient’s visits.' }, { status: 400 });
      }
    }

    // Storage limit is checked before anything is uploaded.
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

    const documentType = getDocumentType(check.filename, check.contentType);
    const finalCategory = category || inferDocumentCategory(check.filename, undefined);
    const tags = tagsRaw ? tagsRaw.split(',').map((t) => t.trim().slice(0, 50)).filter(Boolean).slice(0, 50) : [];

    let fileUrl: string;
    let cloudinaryMeta: Record<string, string> | undefined;

    if (useCloudinary) {
      const uploadFile = new File([new Uint8Array(check.buffer)], check.filename, { type: check.contentType });
      const owner = { tenantId, tenantSlug: await getTenantSubdomain(tenantId) };
      const uploadResult = await uploadDocumentToCloudinary(uploadFile, finalCategory, owner, {
        resourceType: documentType === 'image' ? 'image' : 'raw',
        tags,
      });

      if (!uploadResult.success || !uploadResult.data) {
        return NextResponse.json(
          { success: false, error: 'Failed to upload file' },
          { status: 502 }
        );
      }

      fileUrl = uploadResult.data.secure_url;
      cloudinaryMeta = {
        cloudinaryPublicId: uploadResult.data.public_id,
        cloudinaryResourceType: uploadResult.data.resource_type,
        cloudinaryDeliveryType: uploadResult.data.type,
        ...(uploadResult.data.format ? { cloudinaryFormat: uploadResult.data.format } : {}),
      };
    } else {
      fileUrl = `data:${check.contentType};base64,${check.buffer.toString('base64')}`;
    }

    const certificate = finalCategory === 'medical_certificate' && medicalCertificateData && medicalCertificateData !== 'invalid' ? medicalCertificateData : null;
    const toDate = (v: unknown) => (v ? new Date(v as string) : null);
    const values: NewDocument = {
      title: title || check.filename,
      description: description ?? null,
      category: finalCategory as NewDocument['category'],
      documentType,
      filename: check.filename,
      originalFilename: check.filename,
      contentType: check.contentType,
      size: check.buffer.length,
      url: fileUrl,
      scanned,
      uploadedById: session.userId,
      uploadDate: new Date(),
      status: 'active',
      tags,
      notes: notes ?? null,
      isConfidential,
      metadata: cloudinaryMeta ?? null,
      expiryDate: expiryDate ?? null,
      patientId: patientId ? patientId.toLowerCase() : null,
      visitId: visitId ? visitId.toLowerCase() : null,
      referral: finalCategory === 'referral' && referralData && referralData !== 'invalid' ? (referralData as NewDocument['referral']) : null,
      imaging: finalCategory === 'imaging' && imagingData && imagingData !== 'invalid' ? (imagingData as NewDocument['imaging']) : null,
      labResultMetadata: finalCategory === 'laboratory_result' && labResultData && labResultData !== 'invalid' ? (labResultData as NewDocument['labResultMetadata']) : null,
    };
    if (certificate) {
      // An issue date left blank is the day it was filed. Its "valid until" is the document's
      // expiry, so the expiry alerts pick certificates up.
      values.medicalCertificateIssueDate = toDate(certificate.issueDate) ?? new Date();
      values.medicalCertificateValidUntil = toDate(certificate.validUntil);
      values.medicalCertificatePurpose = certificate.purpose ?? null;
      values.medicalCertificateRestrictions = certificate.restrictions ?? null;
      if (certificate.validUntil && !expiryDate) values.expiryDate = new Date(certificate.validUntil);
    }

    const created = await createDocument(tenantId, values);
    const document = { _id: created.id, documentCode: created.documentCode };

    after(() => createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId,
      action: 'create',
      resource: 'document',
      resourceId: document._id,
      dataSubject: patientId,
      isSensitive: Boolean(patientId),
      description: `Uploaded document ${document.documentCode}${isConfidential ? ' (staff only)' : ''}`,
    }));

    return NextResponse.json({ success: true, data: withStreamUrls(await documentAnswer(tenantId, created)) }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating document:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create document' },
      { status: 500 }
    );
  }
}
