import { NextRequest, NextResponse, after } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { addLabAttachment, getLabRow, labAttachmentBytes, labDocs, populateLabs } from '@/lib/data/lab-results';
import { validateUpload } from '@/lib/upload-validation';
import { AttachmentStoreError, storeAttachment } from '@/lib/attachment-file';
import { LAB_STAFF_TRANSITIONS, isLabRole } from '@/lib/lab-results';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'lab-results', 'update');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Lab result');

    const formData = await request.formData();
    const file = formData.get('file');
    const notes = formData.get('notes');

    const check = await validateUpload(file instanceof File ? file : null);
    if (!check.ok) {
      return NextResponse.json({ success: false, error: check.error }, { status: check.status });
    }

    const current = await getLabRow(tenantId, id);
    if (!current) return notFound('Lab result');

    const labStaff = isLabRole(session.role);
    if (labStaff && !LAB_STAFF_TRANSITIONS[current.status]) {
      return NextResponse.json(
        { success: false, error: 'This result has been reviewed or cancelled; changes now go through the clinician' },
        { status: 403 }
      );
    }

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
      kind: 'lab-result',
      usedBytes: () => labAttachmentBytes(current.id),
    });
    // Only a file sent as the result completes an open request; a request form or sample photo doesn't.
    const added = await addLabAttachment(
      tenantId,
      id,
      {
        filename: check.filename,
        contentType: check.contentType,
        size: check.buffer.length,
        url,
        notes: typeof notes === 'string' && notes ? notes.slice(0, 2000) : undefined,
        uploadedById: session.userId,
      },
      formData.get('complete') === '1' ? { by: session.userId, labStaff } : null
    );
    if (!added) return notFound('Lab result');
    const { row: saved, completedNow } = added;

    if (completedNow && saved.awaitingReview) {
      const held = { _id: saved.id, orderedBy: saved.orderedById, request: { testType: saved.requestTestType ?? undefined } };
      after(async () => {
        try {
          const { notifyDoctorToReview } = await import('@/lib/automations/lab-notifications');
          await notifyDoctorToReview(held, tenantId);
        } catch (error) {
          console.error('Error asking for lab result review:', error);
        }
      });
    }

    // Same as completing it by hand: tell the patient and the ordering doctor.
    if (completedNow && !saved.awaitingReview && !saved.notificationSent) {
      const labResultId = saved.id;
      after(async () => {
        try {
          const { sendLabResultNotification } = await import('@/lib/automations/lab-notifications');
          await sendLabResultNotification({
            labResultId,
            tenantId,
            sendSMS: true,
            sendEmail: true,
            sendNotification: true,
          });
        } catch (error) {
          console.error('Error sending automatic lab result notification:', error);
        }
      });
    }

    // File contents never go back in JSON; they open through ./files/[fileId].
    const [data] = await labDocs([saved], { attachments: true });
    await populateLabs(tenantId, [data], {});
    return NextResponse.json({ success: true, data });
  } catch (error: any) {
    if (error instanceof AttachmentStoreError) {
      return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    }
    console.error('Error uploading lab result file:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to upload file' },
      { status: 500 }
    );
  }
}
