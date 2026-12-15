import { NextRequest, NextResponse } from 'next/server';
import { isHexId } from '@/lib/db/ids';
import { apiInvoices, type InvoiceStatus } from '@/lib/data/invoices';
import { requireApiKey, isApiError, apiError, pageParams, pageOf } from '@/lib/api-keys';
import { serializeInvoice } from '@/lib/public-api';

const STATUSES = ['unpaid', 'partial', 'paid', 'refunded'];

/** GET /api/v1/invoices — newest first. Query: limit, cursor, status, patient_id, updated_since. */
export async function GET(request: NextRequest) {
  const ctx = await requireApiKey(request, 'invoices:read');
  if (isApiError(ctx)) return ctx;
  const page = pageParams(request);
  if (page instanceof NextResponse) return page;

  const sp = request.nextUrl.searchParams;
  const filter: Parameters<typeof apiInvoices>[1] = { limit: page.limit + 1 };
  if (page.after) filter.beforeId = String(page.after);
  const status = sp.get('status');
  if (status) {
    if (!STATUSES.includes(status)) return apiError(400, 'invalid_parameter', `status must be one of ${STATUSES.join(', ')}.`);
    filter.status = status as InvoiceStatus;
  }
  const patientId = sp.get('patient_id');
  if (patientId) {
    if (!isHexId(patientId.toLowerCase())) return apiError(400, 'invalid_parameter', 'patient_id is not a valid id.');
    filter.patientId = patientId;
  }
  const since = sp.get('updated_since');
  if (since) {
    const d = new Date(since);
    if (Number.isNaN(d.getTime())) return apiError(400, 'invalid_parameter', 'updated_since must be an ISO 8601 date.');
    filter.updatedSince = d;
  }

  const rows = await apiInvoices(ctx.tenantId, filter);
  return NextResponse.json(pageOf(rows.map(serializeInvoice), page.limit));
}
