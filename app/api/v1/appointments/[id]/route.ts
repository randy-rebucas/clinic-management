import { NextRequest, NextResponse } from 'next/server';
import { requireApiKey, isApiError, apiError } from '@/lib/api-keys';
import { getTenantTimezone } from '@/lib/clinic-timezone';
import { serializeAppointment } from '@/lib/public-api';
import { appointmentDoc, getAppointmentRow } from '@/lib/data/appointments';

/** GET /api/v1/appointments/:id */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireApiKey(request, 'appointments:read');
  if (isApiError(ctx)) return ctx;
  const { id } = await params;

  const row = await getAppointmentRow(ctx.tenantId, id);
  if (!row) return apiError(404, 'not_found', 'No such appointment.');
  return NextResponse.json(serializeAppointment(appointmentDoc(row), await getTenantTimezone(ctx.tenantId)));
}
