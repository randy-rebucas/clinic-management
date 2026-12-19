import { NextRequest, NextResponse, after } from 'next/server';
import { applyPartnerResult, labsForWebhook } from '@/lib/data/lab-results';
import { stripNul } from '@/lib/api/validate';
import { handleLabResultWebhook, labsWithOwnWebhookSecret, labWebhookSecret, verifyWebhookSignature } from '@/lib/lab-integration';

// Webhook endpoint for receiving lab results from third-party labs
export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text();

    // A lab with its own secret is held to the requests sent to it; the shared secret can't say
    // which lab is calling.
    const labCode = request.headers.get('x-lab-code')?.trim() || null;
    const ownSecret = labCode ? labWebhookSecret(labCode) : null;
    const secret = ownSecret ?? process.env.LAB_WEBHOOK_SECRET;

    // The webhook writes clinical results, so a valid signature is always required.
    if (!secret) {
      return NextResponse.json(
        { success: false, error: 'Lab webhook is not configured' },
        { status: 503 }
      );
    }
    const signatureOk = verifyWebhookSignature(rawBody, {
      signature: request.headers.get('x-webhook-signature'),
      timestamp: request.headers.get('x-webhook-timestamp'),
    }, secret);
    if (!signatureOk) {
      return NextResponse.json(
        { success: false, error: 'Invalid webhook signature' },
        { status: 401 }
      );
    }

    let body: any;
    try {
      body = stripNul(JSON.parse(rawBody));
    } catch {
      return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
    }

    // Extract lab configuration from webhook (or use lab identifier)
    const labConfig = {
      labName: body.labName || 'Unknown Lab',
      integrationType: 'api' as const,
    };

    // Process webhook payload
    const resultPayload = await handleLabResultWebhook(labConfig, body);

    if (!resultPayload) {
      return NextResponse.json(
        { success: false, error: 'Invalid webhook payload' },
        { status: 400 }
      );
    }

    if (typeof resultPayload.externalRequestId !== 'string' || !resultPayload.externalRequestId) {
      return NextResponse.json({ success: false, error: 'Invalid webhook payload' }, { status: 400 });
    }

    // Only requests this system actually sent; when the lab echoes our request code,
    // it must match too. An id shared by several clinics' requests is rejected.
    // The shared secret only reaches labs that don't have their own; leaving out X-Lab-Code
    // must not let one lab write into another lab's requests.
    const matches = await labsForWebhook({
      externalRequestId: resultPayload.externalRequestId,
      labCode: ownSecret ? labCode! : undefined,
      notLabCodes: ownSecret ? undefined : labsWithOwnWebhookSecret(),
      requestCode: typeof body.requestCode === 'string' && body.requestCode ? body.requestCode : undefined,
    });
    if (matches.length > 1) {
      return NextResponse.json(
        { success: false, error: 'Ambiguous request id; include requestCode' },
        { status: 409 }
      );
    }
    const labResult = matches[0];

    if (!labResult) {
      return NextResponse.json(
        { success: false, error: 'Lab result not found' },
        { status: 404 }
      );
    }

    // A result already applied (a retry or a replay) changes nothing; a correction comes with a
    // new result id.
    const resultId = resultPayload.externalResultId ? String(resultPayload.externalResultId) : null;
    if (resultId && labResult.thirdPartyExternalResultId === resultId) {
      return NextResponse.json({ success: true, data: { requestCode: labResult.requestCode, status: 'received', duplicate: true } });
    }

    // Results from outside go to the ordering clinician before the patient hears; a correction to a
    // reviewed result needs a fresh review.
    await applyPartnerResult(labResult.id, {
      results: resultPayload.results,
      resultDate: new Date(resultPayload.resultDate),
      referenceRanges: resultPayload.referenceRanges,
      abnormalFlags: resultPayload.abnormalFlags,
      interpretation: resultPayload.interpretation,
      externalResultId: resultId,
    });

    if (labResult.tenantId) {
      const held = { _id: labResult.id, orderedBy: labResult.orderedById, request: { testType: labResult.requestTestType ?? undefined } };
      const tenantId = labResult.tenantId;
      after(async () => {
        try {
          const { notifyDoctorToReview } = await import('@/lib/automations/lab-notifications');
          await notifyDoctorToReview(held, tenantId);
        } catch (error) {
          console.error('Error asking for lab result review:', error);
        }
      });
    }

    return NextResponse.json({
      success: true,
      data: {
        requestCode: labResult.requestCode,
        status: 'received',
      },
    });
  } catch (error: any) {
    console.error('Error processing lab result webhook:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to process webhook' },
      { status: 500 }
    );
  }
}
