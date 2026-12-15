import { NextRequest, NextResponse } from 'next/server';
import { requireApiKey, isApiError, apiError } from '@/lib/api-keys';
import { serializeInvoice } from '@/lib/public-api';
import { getInvoice } from '@/lib/data/invoices';

/** GET /api/v1/invoices/:id */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireApiKey(request, 'invoices:read');
  if (isApiError(ctx)) return ctx;
  const { id } = await params;

  const i = await getInvoice(ctx.tenantId, id);
  if (!i) return apiError(404, 'not_found', 'No such invoice.');
  return NextResponse.json(serializeInvoice(i));
}
