import { NextRequest, NextResponse, after } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { logRecordOpened } from '@/lib/audit';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { patientAtClinic } from '@/lib/data/appointments';
import { visitExists } from '@/lib/data/visits';
import { findTenantAccount } from '@/lib/data/users';
import {
  LabInputError,
  getLab,
  getLabRow,
  labDocs,
  labHistory,
  orderTests,
  populateLabs,
  updateLab,
  type LabChanges,
} from '@/lib/data/lab-results';
import { updateLabResultSchema } from '@/lib/lab-result-schema';
import { LAB_STAFF_FIELDS, LAB_STAFF_TRANSITIONS, RESULT_FIELDS, canReviewLabs, isLabRole } from '@/lib/lab-results';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'lab-results', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Lab result');

    // File contents (inline data URLs) are not sent; files open through ./files/[fileId].
    const labResult = await getLab(tenantId, id, {
      attachments: true,
      populate: {
        patientFields: ['firstName', 'lastName', 'patientCode', 'email', 'phone', 'dateOfBirth'],
        visitFields: ['visitCode', 'date', 'visitType'],
        users: ['orderedBy', 'receivedBy', 'performedBy', 'reviewedBy'],
      },
    });
    if (!labResult) return notFound('Lab result');
    const patientId = String(labResult.patient?._id ?? (await getLabRow(tenantId, id))?.patientId ?? '');

    // The patient's earlier results for the same test, so each value can be read against the last.
    const testType = String(labResult.request?.testType ?? '').trim();
    const history = testType && patientId ? await labHistory(tenantId, { _id: labResult._id, patient: patientId, testType, orderDate: labResult.orderDate }) : [];

    // Every test placed in the same order (this one included), so staff can move between them.
    // Values too: results for the whole order are entered on one screen.
    const orderTestDocs = labResult.orderCode
      ? (await orderTests(tenantId, labResult.orderCode)).map((t) =>
          Object.fromEntries(
            ['_id', 'requestCode', 'status', 'results', 'referenceRanges', 'abnormalFlags', 'interpretation', 'resultDate']
              .filter((k) => t[k] !== undefined)
              .map((k) => [k, t[k]])
              .concat([['request', { testType: t.request?.testType, urgency: t.request?.urgency }]])
          )
        )
      : [];

    after(() =>
      logRecordOpened({ session, tenantId, resource: 'lab_result', resourceId: id, patientId: patientId || undefined, request })
    );
    return NextResponse.json({ success: true, data: labResult, history, orderTests: orderTestDocs.length > 1 ? orderTestDocs : [] });
  } catch (error: any) {
    console.error('Error fetching lab result:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch lab result' },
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

  const permissionCheck = await requirePermission(session, 'lab-results', 'update');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Lab result');

    const parsed = await parseBody(request, updateLabResultSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    if (body.status === 'reviewed' && !canReviewLabs(session.role)) {
      return NextResponse.json({ success: false, error: 'Results are reviewed by the clinician' }, { status: 403 });
    }
    // Lab staff work the request; changing what was ordered stays with the clinicians.
    if (isLabRole(session.role) && Object.keys(body).some((k) => body[k as keyof typeof body] !== undefined && !LAB_STAFF_FIELDS.has(k))) {
      return NextResponse.json({ success: false, error: 'Lab staff can only update progress and results' }, { status: 403 });
    }

    if (body.patient && !(await patientAtClinic(tenantId, body.patient))) {
      return NextResponse.json({ success: false, error: 'Invalid patient' }, { status: 400 });
    }
    if (body.visit && !(await visitExists(tenantId, body.visit))) {
      return NextResponse.json({ success: false, error: 'Invalid visit' }, { status: 400 });
    }
    if (body.orderedBy && body.orderedBy !== session.userId && !(await findTenantAccount(tenantId, { id: body.orderedBy.toLowerCase() }))) {
      return NextResponse.json({ success: false, error: 'Invalid staff member' }, { status: 400 });
    }

    // The reviewer is always the current user; never taken from the body.
    const { reviewedBy: _rb, reviewedAt: _ra, ...given } = body;
    const update: LabChanges = {};
    for (const [key, value] of Object.entries(given)) {
      if (value !== undefined) (update as Record<string, unknown>)[key] = value;
    }
    if ((body.results || body.status === 'completed') && !body.resultDate) {
      update.resultDate = new Date();
    }
    if (body.status === 'reviewed') {
      update.reviewedBy = session.userId;
      update.reviewedAt = new Date();
    }

    const old = await getLabRow(tenantId, id);
    if (!old) return notFound('Lab result');

    const labStaff = isLabRole(session.role);
    if (labStaff) {
      const allowed = LAB_STAFF_TRANSITIONS[old.status];
      if (!allowed) {
        return NextResponse.json(
          { success: false, error: 'This result has been reviewed or cancelled; changes now go through the clinician' },
          { status: 403 }
        );
      }
      if (body.status && !allowed.includes(body.status)) {
        return NextResponse.json(
          { success: false, error: 'Lab staff can receive and complete requests; cancelling or reopening stays with the clinician' },
          { status: 403 }
        );
      }
    }

    const unset: NonNullable<LabChanges['unset']> = [];
    const changesResult = RESULT_FIELDS.some((f) => body[f as keyof typeof body] !== undefined);
    if (old.status === 'reviewed' && changesResult && body.status !== 'reviewed') {
      // The sign-off covered the old values: changed results go back for review.
      update.status = 'completed';
      unset.push('reviewedBy', 'reviewedAt');
    }
    const newStatus = update.status ?? old.status;
    const statusChangedToCompleted = old.status !== 'completed' && newStatus === 'completed';
    const statusChangedToReviewed = old.status !== 'reviewed' && newStatus === 'reviewed';
    // A result the lab completes is only shared with the patient after a clinician reviews it.
    if (labStaff && statusChangedToCompleted) update.awaitingReview = true;
    if (statusChangedToReviewed) unset.push('awaitingReview');

    // Who took the request in, and who entered the results: the first person to do each.
    if (body.status === 'in-progress' && !old.receivedById) {
      update.receivedBy = session.userId;
      update.receivedAt = new Date();
    }
    if ((body.results || body.status === 'completed') && !old.performedById) {
      update.performedBy = session.userId;
    }
    update.unset = unset;

    const saved = await updateLab(tenantId, id, update);
    if (!saved) return notFound('Lab result');

    const [labResult] = await labDocs([saved], { attachments: true });
    await populateLabs(tenantId, [labResult], { users: ['orderedBy', 'receivedBy', 'performedBy', 'reviewedBy'] });

    if (labStaff && statusChangedToCompleted) {
      const held = { _id: saved.id, orderedBy: saved.orderedById, request: { testType: saved.requestTestType ?? undefined } };
      after(async () => {
        try {
          const { notifyDoctorToReview } = await import('@/lib/automations/lab-notifications');
          await notifyDoctorToReview(held, tenantId);
        } catch (error) {
          console.error('Error asking for lab result review:', error);
        }
        // The patient hears their results are in (values hidden until review): one message for the
        // order, sent once the rest of it, saved right after this, has had a moment to land.
        try {
          const { sendResultsInNotice, RESULTS_IN_SETTLE_MS } = await import('@/lib/automations/lab-notifications');
          await sendResultsInNotice(held._id, tenantId, { settleMs: RESULTS_IN_SETTLE_MS });
        } catch (error) {
          console.error('Error telling the patient their lab results are in:', error);
        }
      });
    }

    const tellPatient = statusChangedToReviewed || (statusChangedToCompleted && !saved.awaitingReview);
    if (tellPatient && !saved.notificationSent) {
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

    return NextResponse.json({ success: true, data: labResult });
  } catch (error: any) {
    console.error('Error updating lab result:', error);
    if (error instanceof LabInputError) {
      return NextResponse.json(
        { success: false, error: 'Invalid lab result data' },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { success: false, error: 'Failed to update lab result' },
      { status: 500 }
    );
  }
}
