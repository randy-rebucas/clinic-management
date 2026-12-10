import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiKey, isApiError, apiError, pageParams, pageOf, parseApiBody } from '@/lib/api-keys';
import { serializePatient } from '@/lib/public-api';
import { apiListPatients } from '@/lib/data/patient-roster';
import { createClinicPatient, PatientInputError, type PatientDoc } from '@/lib/data/patients';
import { NOT_NULL_VIOLATION, pgError } from '@/lib/db/errors';
import { patientCreatedWebhook } from '@/lib/webhook-model-hooks';

/**
 * GET /api/v1/patients — the clinic's patients, newest first.
 * Query: limit (1–100), cursor, q (name, code, phone or email), updated_since (ISO date).
 */
export async function GET(request: NextRequest) {
  const ctx = await requireApiKey(request, 'patients:read');
  if (isApiError(ctx)) return ctx;
  const page = pageParams(request);
  if (page instanceof NextResponse) return page;

  const sp = request.nextUrl.searchParams;
  const search = sp.get('q')?.trim().slice(0, 100) || undefined;
  const since = sp.get('updated_since');
  let updatedSince: Date | null = null;
  if (since) {
    updatedSince = new Date(since);
    if (Number.isNaN(updatedSince.getTime())) return apiError(400, 'invalid_parameter', 'updated_since must be an ISO 8601 date.');
  }

  const rows = await apiListPatients(ctx.tenantId, {
    before: page.after ? String(page.after) : null,
    search,
    updatedSince,
    take: page.limit + 1,
  });
  return NextResponse.json(pageOf(rows.map(serializePatient), page.limit));
}

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().min(1).max(max);

const CreateSchema = z.object({
  first_name: text(100),
  middle_name: z.string().trim().max(100).optional(),
  last_name: text(100),
  suffix: z.string().trim().max(20).optional(),
  date_of_birth: ymd,
  sex: z.enum(['male', 'female', 'other']),
  phone: z.string().trim().min(7).max(30),
  email: z.string().trim().toLowerCase().email().max(254).optional(),
  address: z.object({
    street: text(200),
    city: text(200),
    state: text(200),
    zip_code: text(20),
  }),
});

/**
 * POST /api/v1/patients — register a patient. No welcome message is sent (imports would
 * otherwise text every patient); the clinic's plan limits apply.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireApiKey(request, 'patients:write');
  if (isApiError(ctx)) return ctx;
  const parsed = await parseApiBody(request, CreateSchema);
  if (parsed instanceof NextResponse) return parsed;
  const b = parsed.data;

  const { checkSubscriptionLimit } = await import('@/lib/subscription-limits');
  const limit = await checkSubscriptionLimit(ctx.tenantId, 'createPatient');
  if (!limit.allowed) return apiError(403, 'plan_limit', limit.reason || 'The clinic has reached its plan’s patient limit.');

  const dateOfBirth = new Date(`${b.date_of_birth}T00:00:00Z`);
  if (Number.isNaN(dateOfBirth.getTime())) return apiError(400, 'validation_failed', 'date_of_birth: not a real date');

  let patient: PatientDoc;
  try {
    patient = await createClinicPatient(ctx.tenantId, {
      firstName: b.first_name,
      middleName: b.middle_name,
      lastName: b.last_name,
      suffix: b.suffix,
      dateOfBirth,
      sex: b.sex,
      phone: b.phone,
      email: b.email,
      address: { street: b.address.street, city: b.address.city, state: b.address.state, zipCode: b.address.zip_code },
    });
  } catch (error) {
    if (error instanceof PatientInputError || pgError(error)?.code === NOT_NULL_VIOLATION) {
      return apiError(400, 'validation_failed', 'The patient record is not valid.');
    }
    throw error;
  }

  // Mongoose's save hook sent patient.created; Postgres has no hook, so it goes out here.
  patientCreatedWebhook(patient);
  return NextResponse.json(serializePatient(patient), { status: 201 });
}
