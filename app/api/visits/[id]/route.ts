import { NextRequest, NextResponse, after } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { logRecordOpened } from '@/lib/audit';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { updateVisitSchema, signatureWithMetadata, touchesAttestedFields } from '@/lib/visit-schema';
import { findConsultBlocker } from '@/lib/queue-consult';
import { callNextPatient } from '@/lib/automations/queue-auto-call';
import { newestEntryOfPatient, updateQueueEntry, type QueueValues } from '@/lib/data/queue';
import { patientAtClinic } from '@/lib/data/appointments';
import { findTenantAccount } from '@/lib/data/users';
import { VisitInputError, deleteVisit, getVisit, populateVisits, updateVisit, visitDocs } from '@/lib/data/visits';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'visits', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) {
      return NextResponse.json(
        { success: false, error: 'Invalid visit ID' },
        { status: 400 }
      );
    }

    // File contents stay out of the JSON; they open through ./files/[fileId]. The linked orders are ids.
    const visit = await getVisit(tenantId, id);

    if (!visit) return notFound('Visit');
    after(() =>
      logRecordOpened({ session, tenantId, resource: 'visit', resourceId: id, patientId: (visit.patient as { _id?: string } | null)?._id, request })
    );
    return NextResponse.json({ success: true, data: visit });
  } catch (error: any) {
    console.error('Error fetching visit:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch visit' },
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

  const permissionCheck = await requirePermission(session, 'visits', 'update');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Visit');

    const parsed = await parseBody(request, updateVisitSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    if (body.patient) {
      if (!(await patientAtClinic(tenantId, body.patient))) {
        return NextResponse.json(
          { success: false, error: 'Invalid patient selected. Please select a patient from this clinic.' },
          { status: 400 }
        );
      }
    }
    if (body.provider && body.provider !== session.userId) {
      const provider = await findTenantAccount(tenantId, { id: body.provider.toLowerCase() });
      if (!provider) {
        return NextResponse.json({ success: false, error: 'Invalid provider' }, { status: 400 });
      }
    }

    const update: Parameters<typeof updateVisit>[2] = { ...body };
    if (body.digitalSignature) {
      update.digitalSignature = signatureWithMetadata(body.digitalSignature, session.userId, request);
    }
    if (touchesAttestedFields(body)) update.contentAuthor = session.userId;

    const saved = await updateVisit(tenantId, id, update);
    if (!saved) return notFound('Visit');
    const oldVisit = { status: saved.before };
    const statusChangedToClosed = oldVisit.status !== 'closed' && body.status === 'closed';

    const [visit] = await populateVisits(tenantId, await visitDocs([saved.row], { attachments: true, links: true }), {
      patientFields: ['firstName', 'lastName', 'patientCode', 'email', 'phone'],
    });

    let nextCalled: Awaited<ReturnType<typeof callNextPatient>> = null;

    // Update queue status based on visit status change
    if (body.status && oldVisit.status !== body.status) {
      const queueStatusMap: Record<string, 'in-progress' | 'completed' | 'cancelled'> = {
        'open': 'in-progress',
        'closed': 'completed',
        'cancelled': 'cancelled'
      };

      const newQueueStatus = queueStatusMap[body.status];

      if (newQueueStatus) {
        try {
          const updateData: QueueValues = { status: newQueueStatus };
          if (newQueueStatus === 'completed') {
            updateData.completedAt = new Date();
          }

          // Closing a visit finishes a patient at the lab too; opening a note never pulls them back in.
          const entry = await newestEntryOfPatient(
            tenantId,
            saved.row.patientId,
            newQueueStatus === 'in-progress' ? ['waiting', 'in-progress'] : ['waiting', 'in-progress', 'away']
          );
          // Opening a note doesn't jump the line: a waiting patient stays waiting while their doctor is busy.
          const blocked =
            newQueueStatus === 'in-progress' &&
            entry?.status === 'waiting' &&
            (await findConsultBlocker(tenantId, { _id: entry.id, doctor: entry.doctorId }));

          if (entry && !blocked) {
            const before = entry;
            // Only if it hasn't moved since it was read; a desk that got there first wins.
            await updateQueueEntry(entry, updateData, { guardStatus: true });
            // Only a patient leaving consult frees the doctor, not closing the note of someone at the lab.
            if (newQueueStatus === 'completed' && before.status === 'in-progress') {
              nextCalled = await callNextPatient(tenantId, before.doctorId);
            }
            // The line moved; calling someone in above already takes care of this.
            if (before && !nextCalled) {
              after(() =>
                import('@/lib/automations/queue-notifications')
                  .then(({ notifyQueuePositions }) => notifyQueuePositions(tenantId))
                  .catch((error) => console.error('Error updating the queue after a visit change:', error))
              );
            }
          }
        } catch (queueError) {
          console.error('Error updating queue status:', queueError);
        }
      }
    }

    // Auto-create or update prescription if medications are present in treatment plan. Drafts
    // wait; finishing a draft is when the prescription is first made, so the patient hears then.
    let prescriptionId: string | undefined;
    if (visit.status !== 'draft' && body.treatmentPlan?.medications && body.treatmentPlan.medications.length > 0) {
      try {
        const { updatePrescriptionFromVisit } = await import('@/lib/automations/prescription-from-visit');
        const prescription = await updatePrescriptionFromVisit({
          visitId: visit._id,
          tenantId: ctx.tenantId,
          createdBy: session.userId,
          shouldSendNotification: oldVisit.status === 'draft',
        });
        if (prescription && (prescription as any)._id) {
          prescriptionId = (prescription as any)._id.toString();
        }
      } catch (error) {
        console.error('Error auto-updating prescription from visit:', error);
      }
    }

    // Closing a visit triggers billing, follow-up scheduling and the visit summary.
    // after() keeps the work alive past the response on serverless runtimes.
    if (statusChangedToClosed) {
      const visitId = visit._id;
      const hasFollowUp = !!saved.row.followUpDate;
      after(async () => {
        const { generateInvoiceForVisit } = await import('@/lib/automations/invoice-generation');
        const { notifyFrontDeskOfClosedVisit, notifyFrontDeskToDispense } = await import('@/lib/automations/front-desk');
        try {
          await generateInvoiceForVisit({
            visitId,
            tenantId,
            createdBy: session.userId,
            sendNotification: true,
            sendEmail: true,
          });
        } catch (error) {
          console.error('Error generating automatic invoice:', error);
        }
        // After the invoice exists, so the front desk is sent straight to it.
        // The prescription was made from the treatment plan above, before the response.
        await Promise.all([
          notifyFrontDeskOfClosedVisit({ visitId, tenantId, closedBy: session.userId }),
          notifyFrontDeskToDispense({ visitId, tenantId, closedBy: session.userId }),
        ]);

        if (hasFollowUp) {
          try {
            const { scheduleFollowupAppointment } = await import('@/lib/automations/followup-scheduling');
            await scheduleFollowupAppointment({
              visitId,
              tenantId,
              sendNotification: true,
              sendEmail: true,
              sendSMS: true,
            });
          } catch (error) {
            console.error('Error scheduling follow-up appointment:', error);
          }
        }

        try {
          const { sendVisitSummary } = await import('@/lib/automations/visit-summaries');
          await sendVisitSummary({
            visitId,
            tenantId,
            sendSMS: true,
            sendEmail: true,
            sendNotification: true,
          });
        } catch (error) {
          console.error('Error sending visit summary:', error);
        }
      });
    }

    return NextResponse.json({ success: true, data: visit, prescriptionId, nextCalled });
  } catch (error: any) {
    if (error instanceof VisitInputError) {
      return NextResponse.json({ success: false, error: 'Invalid visit data' }, { status: 400 });
    }
    console.error('Error updating visit:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update visit' },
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

  const permissionCheck = await requirePermission(ctx.session, 'visits', 'delete');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Visit');

    const result = await deleteVisit(ctx.tenantId, id);
    if (result === 'missing') return notFound('Visit');
    if (result === 'has-records') {
      return NextResponse.json(
        {
          success: false,
          code: 'VISIT_HAS_RECORDS',
          error: "This visit has prescriptions, lab tests, a bill or other records, so it can't be deleted. Cancel the visit instead.",
        },
        { status: 409 }
      );
    }
    return NextResponse.json({ success: true, data: {} });
  } catch (error) {
    console.error('Error deleting visit:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete visit' },
      { status: 500 }
    );
  }
}
