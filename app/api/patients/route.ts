import { NextRequest, NextResponse, after } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { getSettings } from '@/lib/settings';
import logger from '@/lib/logger';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createPatientSchema, cleanPatientInput } from '@/lib/patient-schema';
import { patientCreatedWebhook } from '@/lib/webhook-model-hooks';
import { createClinicPatient, listClinicPatients, PatientInputError, type PatientListQuery, type SegmentFlag } from '@/lib/data/patients';
import { pgError } from '@/lib/db/errors';
import { logPatientChange, patientChanges } from './_lib/patient-audit';
import { SEGMENT_FLAG_KEYS } from '@/lib/patient-age-bands';

export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Check permission to read patients
  const permissionCheck = await requirePermission(session, 'patients', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const searchParams = request.nextUrl.searchParams;

    const search = searchParams.get('search') || '';
    const sex = searchParams.get('sex') || '';
    const active = searchParams.get('active');
    const minAge = searchParams.get('minAge');
    const maxAge = searchParams.get('maxAge');
    const sortBy = searchParams.get('sortBy') || 'createdAt';
    const limit = searchParams.get('limit');
    const page = searchParams.get('page') || '1';

    // Only this clinic's patients; tenant-less legacy records and other clinics' patients
    // are never listed (the old `global=true` cross-clinic listing is no longer honoured).
    const query: Omit<PatientListQuery, 'limit' | 'offset'> = {
      search: search || undefined,
      city: searchParams.get('city') || undefined,
      state: searchParams.get('state') || undefined,
      sortOrder: searchParams.get('sortOrder') === 'asc' ? 'asc' : 'desc',
      sortBy: (['name', 'dateOfBirth', 'patientCode', 'createdAt', 'updatedAt', 'lastName', 'firstName'] as const).find((k) => k === sortBy) ?? 'createdAt',
    };
    if (sex === 'male' || sex === 'female' || sex === 'other') query.sex = sex;
    if (active !== null) query.active = active === 'true';

    // Age range filter
    const now = new Date();
    if (maxAge) query.bornFrom = new Date(now.getFullYear() - (parseInt(maxAge) || 0) - 1, now.getMonth(), now.getDate());
    if (minAge) query.bornTo = new Date(now.getFullYear() - (parseInt(minAge) || 0), now.getMonth(), now.getDate());

    // Segmentation: any of the given tags, and every given segment flag.
    const tags = (searchParams.get('tags') || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 20);
    if (tags.length) query.tags = tags;
    query.flags = (searchParams.get('flags') || '')
      .split(',')
      .filter((f): f is SegmentFlag => (SEGMENT_FLAG_KEYS as readonly string[]).includes(f));

    // Pagination - use settings default if limit not provided
    const settings = await getSettings(tenantId);
    const defaultLimit = settings.generalSettings?.itemsPerPage || 20;
    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(500, Math.max(1, (limit ? parseInt(limit) : defaultLimit) || defaultLimit));
    const skip = (pageNum - 1) * limitNum;

    // Files are kept per clinic and never sent in the list.
    const { rows: patients, total } = await listClinicPatients(tenantId, { ...query, limit: limitNum, offset: skip });

    return NextResponse.json({
      success: true,
      data: patients,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (error: any) {
    console.error('Error fetching patients:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch patients' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Check permission to write/create patients
  const permissionCheck = await requirePermission(session, 'patients', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { checkSubscriptionLimit } = await import('@/lib/subscription-limits');
    const limitCheck = await checkSubscriptionLimit(tenantId, 'createPatient');
    if (!limitCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          error: limitCheck.reason || 'Subscription limit exceeded',
          limit: limitCheck.limit,
          current: limitCheck.current,
          remaining: limitCheck.remaining,
        },
        { status: 403 }
      );
    }

    const parsed = await parseBody(request, createPatientSchema);
    if (isValidationError(parsed)) return parsed;
    const data = cleanPatientInput(parsed.data);

    const patient = await createClinicPatient(tenantId, data);
    // Mongoose's save hook sent patient.created; Postgres has no hook, so it goes out here.
    patientCreatedWebhook(patient);

    await logPatientChange(ctx, request, {
      action: 'create',
      patientId: patient._id,
      description: `Registered as ${patient.patientCode}`,
      changes: patientChanges({}, patient, Object.keys(data)),
    });

    // The welcome text goes to the phone (always present) and the email only when there is one;
    // sendWelcomeMessage checks each channel and the clinic's autoWelcomeMessages setting.
    after(() =>
      import('@/lib/automations/welcome-messages').then(({ sendWelcomeMessage }) => {
        return sendWelcomeMessage({
          patientId: patient._id,
          tenantIds: [tenantId],
          sendSMS: true,
          sendEmail: true,
          sendNotification: false,
        }).catch((error) => {
          console.error('Error sending welcome message:', error);
        });
      }).catch((error) => {
        console.error('Error loading welcome messages module:', error);
      })
    );

    return NextResponse.json({ success: true, data: patient }, { status: 201 });
  } catch (error: any) {
    if (error instanceof PatientInputError) {
      return NextResponse.json({ success: false, error: error.message }, { status: 400 });
    }
    const pg = pgError(error);
    logger.error('Error creating patient', error as Error, { code: pg?.code, constraint: pg?.constraint });
    return NextResponse.json(
      { success: false, error: 'Failed to create patient' },
      { status: 500 }
    );
  }
}
