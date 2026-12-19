import { NextRequest, NextResponse } from 'next/server';
import { requireApiKey, isApiError, apiError } from '@/lib/api-keys';
import { serializePatient } from '@/lib/public-api';
import { apiGetPatient } from '@/lib/data/patient-roster';

/** GET /api/v1/patients/:id */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireApiKey(request, 'patients:read');
  if (isApiError(ctx)) return ctx;
  const { id } = await params;

  const p = await apiGetPatient(ctx.tenantId, id);
  if (!p) return apiError(404, 'not_found', 'No such patient.');
  return NextResponse.json(serializePatient(p));
}
