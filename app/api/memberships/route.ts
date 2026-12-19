import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getPermissionChecker, forbiddenResponse as forbiddenJson } from '@/app/lib/auth-helpers';
import { createAuditLog } from '@/lib/audit';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';
import { membershipPermissions } from '@/lib/membership-access';
import { getClinicPatient, clinicPatientExists } from '@/lib/data/patients';
import { createMembership, listMembershipPage, membershipOfPatient, membershipWithPatient, MembershipExistsError } from '@/lib/data/memberships';
import {
  MEMBERSHIP_TIERS,
  REFERRAL_BONUS,
  SORTS,
  STATUS_FILTERS,
  type MembershipSort,
  type MembershipStatusFilter,
} from '@/lib/memberships';

const membershipCreateSchema = z.object({
  patientId: zObjectId,
  tier: z.enum(MEMBERSHIP_TIERS).optional(),
  referredBy: zObjectId.optional().or(z.literal('').transform(() => undefined)),
  expiryDate: z.coerce.date().nullable().optional(),
});

/**
 * GET /api/memberships
 * Paged list: `page`, `limit`, `search` (patient name or code, membership number), `tier`,
 * `status` (active | due | expired | suspended | inactive), `sort` (newest | points | expiry | name),
 * `patientId`. Points history is not sent here; the record page loads it.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const can = await getPermissionChecker(ctx.session);
  if (!membershipPermissions(can).canRead) return forbiddenJson('Cannot read memberships');

  try {
    const sp = request.nextUrl.searchParams;
    const patientId = sp.get('patientId');
    const tier = sp.get('tier');
    const status = sp.get('status') as MembershipStatusFilter | null;
    const search = sp.get('search')?.trim().slice(0, 100);
    const sort: MembershipSort = (SORTS as readonly string[]).includes(sp.get('sort') || '') ? (sp.get('sort') as MembershipSort) : 'newest';
    const page = Math.max(1, parseInt(sp.get('page') || '1', 10) || 1);
    const limit = Math.min(Math.max(parseInt(sp.get('limit') || '25', 10) || 25, 1), 100);

    if (patientId && !isValidId(patientId)) {
      return NextResponse.json({ success: true, data: [], pagination: { page, limit, total: 0, pages: 0 } });
    }

    const { rows, total } = await listMembershipPage(ctx.tenantId, {
      patientId: patientId || undefined,
      tier: tier && (MEMBERSHIP_TIERS as readonly string[]).includes(tier) ? tier : undefined,
      status: status && (STATUS_FILTERS as readonly string[]).includes(status) ? status : undefined,
      search: search || undefined,
      sort,
      page,
      limit,
    });

    return NextResponse.json({
      success: true,
      data: rows,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('Error fetching memberships:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch memberships' }, { status: 500 });
  }
}

/**
 * POST /api/memberships — enrol a patient. The billing desk enrols at Bronze; a higher tier
 * needs `memberships:write`, as changing a tier does. A referrer gets the bonus with the new member.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const can = await getPermissionChecker(ctx.session);
  const perms = membershipPermissions(can);
  if (!perms.canEnrol) return forbiddenJson('Cannot enrol members');

  const parsed = await parseBody(request, membershipCreateSchema);
  if (isValidationError(parsed)) return parsed;
  const { patientId, tier, referredBy, expiryDate } = parsed.data;

  if (tier && tier !== 'bronze' && !perms.canManage) {
    return forbiddenJson('Only someone who manages memberships can enrol above Bronze');
  }
  if (referredBy && referredBy.toLowerCase() === patientId.toLowerCase()) {
    return NextResponse.json({ success: false, error: 'A patient cannot refer themselves' }, { status: 400 });
  }
  if (expiryDate && expiryDate.getTime() < Date.now()) {
    return NextResponse.json({ success: false, error: 'The end date has already passed' }, { status: 400 });
  }

  try {
    const patient = await getClinicPatient(ctx.tenantId, patientId);
    if (!patient) {
      return NextResponse.json({ success: false, error: 'Patient not found' }, { status: 404 });
    }
    const patientName = `${patient.firstName} ${patient.lastName}`;
    if (referredBy && !(await clinicPatientExists(ctx.tenantId, referredBy))) {
      return NextResponse.json({ success: false, error: 'Referring patient not found' }, { status: 400 });
    }

    const existing = await membershipOfPatient(ctx.tenantId, patientId);
    if (existing) {
      return NextResponse.json(
        { success: false, error: `${patientName} is already a member (${existing.membershipNumber})`, existingId: existing.id },
        { status: 409 }
      );
    }

    const row = await createMembership(ctx.tenantId, {
      patientId: patient._id,
      tier: tier || 'bronze',
      referredById: referredBy,
      expiryDate: expiryDate ?? null,
      performedById: ctx.session.userId,
      bonus: REFERRAL_BONUS,
      referrerNote: `Referral bonus (${patientName} joined)`,
    });
    const membership = await membershipWithPatient(ctx.tenantId, row);

    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'create',
      resource: 'membership',
      resourceId: row.id,
      dataSubject: row.patientId,
      description: `Enrolled ${patientName} as ${row.tier} member ${row.membershipNumber}`,
    });

    return NextResponse.json({ success: true, data: membership }, { status: 201 });
  } catch (error: any) {
    if (error instanceof MembershipExistsError) {
      return NextResponse.json({ success: false, error: 'Patient already has a membership' }, { status: 409 });
    }
    console.error('Error creating membership:', error);
    return NextResponse.json({ success: false, error: 'Failed to create membership' }, { status: 500 });
  }
}
