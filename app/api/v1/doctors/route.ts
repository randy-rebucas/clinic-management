import { NextRequest, NextResponse } from 'next/server';
import { listDoctorSummaries } from '@/lib/data/doctors';
import { requireApiKey, isApiError } from '@/lib/api-keys';
import { serializeDoctor } from '@/lib/public-api';

/** GET /api/v1/doctors — the clinic's doctors (for booking). `?status=active` by default; `all` for every one. */
export async function GET(request: NextRequest) {
  const ctx = await requireApiKey(request, 'doctors:read');
  if (isApiError(ctx)) return ctx;
  const status = request.nextUrl.searchParams.get('status') ?? 'active';

  const rows = await listDoctorSummaries(ctx.tenantId, { statuses: status === 'all' ? undefined : ['active'], limit: 500 });
  return NextResponse.json({
    data: rows.map((d) => serializeDoctor({ ...d, _id: d.id, specializationId: d.specialization ? { name: d.specialization } : null })),
    has_more: false,
    next_cursor: null,
  });
}
