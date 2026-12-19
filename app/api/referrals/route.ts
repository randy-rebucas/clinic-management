import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createReferralSchema, normalizeReferral, validateReferralRefs } from '@/lib/referral-helpers';
import { createReferral, listReferrals, referralFields, type ReferralFilters } from '@/lib/data/referrals';
import { DIRECTIONS, REFERRAL_STATUSES, URGENCIES, type ReferralStatus } from '@/lib/referrals';
import { myDoctorProfileId } from '@/lib/doctor-access';
import { logReferral, partiesWords } from './_lib/referral-audit';

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

/**
 * GET /api/referrals
 * Paged (`page`) for the referrals list, with `search`, `mine` (referrals the signed-in doctor sent
 * or receives), `toMe` (waiting for the signed-in doctor's answer), `direction`, `status` (or
 * `open`), `urgency` (or `high` = urgent or STAT), `waiting` (days-waiting bucket), and `to` (a
 * destination key from the insights).
 * Without `page`: the newest `limit` referrals, filtered by patient/doctor/status/type as before.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'referrals', 'read');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const sp = request.nextUrl.searchParams;
    const pageParam = sp.get('page');
    const page = Math.max(parseInt(pageParam || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(sp.get('limit') || '', 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const empty = () =>
      NextResponse.json({ success: true, data: [], ...(pageParam ? { pagination: { page, limit, total: 0, pages: 1 } } : {}) });

    const filters: ReferralFilters = {};
    for (const [key, value] of [['referringDoctor', sp.get('referringDoctor')], ['receivingDoctor', sp.get('receivingDoctor')], ['patient', sp.get('patientId')]] as const) {
      if (!value) continue;
      if (!isValidId(value)) return empty();
      filters[key] = value;
    }

    const mine = sp.get('mine') === 'true';
    const toMe = sp.get('toMe') === 'true';
    if (mine || toMe) {
      const me = await myDoctorProfileId(tenantId, session.userId);
      if (!me) return empty();
      if (toMe) filters.toMe = me;
      else filters.mine = me;
    }

    const status = sp.get('status');
    if (status === 'open') filters.status = 'open';
    else if (status && (REFERRAL_STATUSES as readonly string[]).includes(status)) filters.status = status as ReferralStatus;

    const type = sp.get('type');
    if (type && ['doctor_to_doctor', 'patient_to_patient', 'external'].includes(type)) filters.type = type as ReferralFilters['type'];

    const direction = sp.get('direction');
    if (direction && (DIRECTIONS as readonly string[]).includes(direction)) filters.direction = direction;

    const urgency = sp.get('urgency');
    if (urgency === 'high') filters.urgency = 'high';
    else if (urgency && (URGENCIES as readonly string[]).includes(urgency)) filters.urgency = urgency as ReferralFilters['urgency'];

    const waiting = sp.get('waiting');
    if (waiting) filters.waiting = waiting;

    const to = (sp.get('to') || '').slice(0, 220);
    if (to.startsWith('d:') && !isValidId(to.slice(2))) return empty();
    filters.to = to;
    filters.search = sp.get('search') || '';

    if (pageParam) {
      const { rows, total } = await listReferrals(tenantId, filters, { offset: (page - 1) * limit, limit, list: true, withTotal: true });
      return NextResponse.json({ success: true, data: rows, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
    }

    const { rows } = await listReferrals(tenantId, filters, { offset: 0, limit, list: false });
    return NextResponse.json({ success: true, data: rows });
  } catch (error: any) {
    console.error('Error fetching referrals:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch referrals' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/referrals
 * Every new referral starts as waiting for a reply. A referral sent by "us" without a named
 * sender is signed with the signed-in doctor's profile.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'referrals', 'write');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const parsed = await parseBody(request, createReferralSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    if ((body.direction === 'internal' || body.direction === 'out') && !body.referringDoctor) {
      body.referringDoctor = (await myDoctorProfileId(tenantId, session.userId)) ?? undefined;
    }

    const { set, problems } = normalizeReferral(body, body.patient);
    if (problems.length) {
      return NextResponse.json({ success: false, error: 'Validation failed', issues: problems }, { status: 400 });
    }

    const refError = await validateReferralRefs({ ...set, patient: body.patient }, tenantId, body.patient);
    if (refError) {
      return NextResponse.json({ success: false, error: refError }, { status: 400 });
    }

    const referral = await createReferral(tenantId, body.patient, set);

    const urgency = referral.urgency && referral.urgency !== 'routine' ? `, ${referral.urgency === 'stat' ? 'STAT' : referral.urgency}` : '';
    await logReferral(ctx, request, {
      action: 'create',
      referralId: referral.id,
      patientId: body.patient,
      description: `${await partiesWords(tenantId, referralFields(referral))} (${referral.referralCode}${urgency})`,
      metadata: { direction: body.direction, urgency: referral.urgency },
    });

    return NextResponse.json({ success: true, data: { _id: referral.id, referralCode: referral.referralCode } }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating referral:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create referral' },
      { status: 500 }
    );
  }
}
