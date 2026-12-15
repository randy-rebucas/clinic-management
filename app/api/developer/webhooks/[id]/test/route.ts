import { NextRequest, NextResponse } from 'next/server';
import { webhookEndpointState } from '@/lib/data/developer';
import { isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { requireDeveloperAdmin } from '@/lib/api/developer-session';
import { sendTestEvent } from '@/lib/webhooks';

/** POST /api/developer/webhooks/:id/test — send a `ping` event now and report the response. */
export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireDeveloperAdmin('webhooks');
  if (isTenantSessionError(ctx)) return ctx;
  const { id } = await params;
  if (!isValidId(id)) return notFound('Webhook endpoint');

  const endpoint = await webhookEndpointState(id.toLowerCase(), ctx.tenantId);
  if (!endpoint) return notFound('Webhook endpoint');
  if (!endpoint.enabled) return NextResponse.json({ success: false, error: 'Switch the endpoint on first.' }, { status: 409 });

  const result = await sendTestEvent(ctx.tenantId, id.toLowerCase());
  return NextResponse.json({ success: true, data: { status: result?.status, responseStatus: result?.responseStatus ?? null, error: result?.error ?? null } });
}
