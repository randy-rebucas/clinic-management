import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  approvePendingAccessRequests,
  createRep,
  findRepByEmail,
  getClinicRep,
  linkRepToClinic,
  listClinicReps,
  sponsoringRepId,
  userEmailTaken,
} from '@/lib/data/reps';
import { pgError, UNIQUE_VIOLATION } from '@/lib/db/errors';
import { notifyRepAddedByClinic } from '@/lib/rep-access';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zEmail } from '@/lib/api/validate';
import { repForClinic } from './_lib/shared-rep';

const REP_STATUSES = ['active', 'inactive', 'on-leave'] as const;

// The UI may send company as { name } and territory as a list; both are stored as strings.
const companyField = z.union([
  z.string().trim().max(200),
  z.object({ name: z.string().trim().max(200).optional() }).transform((c) => c.name || ''),
]);
const territoryField = z.union([
  z.string().trim().max(500),
  z.array(z.string().trim().max(100)).max(50).transform((t) => t.join(', ')),
]);

const createRepSchema = z.object({
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  email: zEmail,
  phone: z.string().trim().max(30).optional(),
  company: companyField.optional(),
  territory: territoryField.optional(),
  products: z.array(z.string().trim().max(200)).max(50).optional(),
  notes: z.string().max(5000).optional(),
});

// GET /api/medical-representatives - Get all medical representatives
export async function GET(request: NextRequest) {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    const { tenantId } = ctx;

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    const company = searchParams.get('company');
    const search = searchParams.get('search');
    const page = Math.max(1, parseInt(searchParams.get('page') || '1') || 1);
    const limit = Math.min(500, Math.max(1, parseInt(searchParams.get('limit') || '50') || 50));
    const skip = (page - 1) * limit;

    // Reps can work with several clinics; membership is rep_tenants.
    const [{ docs: representatives, total }, sponsorId] = await Promise.all([
      listClinicReps(tenantId, {
        status: status && (REP_STATUSES as readonly string[]).includes(status) ? status : undefined,
        company: company || undefined,
        search: search || undefined,
        skip,
        limit,
      }),
      // The rep (if any) paying for this clinic's plan, to badge on the list.
      sponsoringRepId(tenantId),
    ]);

    return NextResponse.json({
      success: true,
      data: representatives.map((rep) => ({
        ...repForClinic(rep, tenantId),
        sponsoring: sponsorId !== null && rep._id === sponsorId,
      })),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    console.error('Error fetching medical representatives:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch medical representatives' }, { status: 500 });
  }
}

// POST /api/medical-representatives - Create a new medical representative
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    const { session, tenantId } = ctx;

    if (!isAdmin(session)) {
      return refuseAccess(session, 'Admin access required', 'medical-representatives');
    }

    const parsed = await parseBody(request, createRepSchema);
    if (isValidationError(parsed)) return parsed;
    const { firstName, lastName, email, phone, company, territory, products, notes } = parsed.data;

    // A rep who already has an account (another clinic added them, or they signed up) is linked to
    // this clinic instead of refused. Their profile is theirs: the typed details don't replace it.
    const existingRep = await findRepByEmail(email);
    if (existingRep) {
      if (existingRep.tenantIds.includes(tenantId.toLowerCase())) {
        return NextResponse.json({ success: false, error: 'This representative is already on your list.' }, { status: 400 });
      }
      await linkRepToClinic(existingRep.id, tenantId);
      const linked = await getClinicRep(tenantId, existingRep.id);
      // Any access request they had pending with this clinic is answered by this.
      await approvePendingAccessRequests(tenantId, existingRep.id, session.userId);
      await notifyRepAddedByClinic(existingRep.id, tenantId);
      return NextResponse.json({
        success: true,
        linked: true,
        data: linked ? repForClinic(linked, tenantId) : null,
        message: 'This rep already has a MyClinicSoft account, so they were added to your list. They’ve been told.',
      });
    }

    // Creating a rep links any existing tenant-less user with this email; refuse rather than
    // attach a clinic staff account to a rep profile.
    if (await userEmailTaken(email)) {
      return NextResponse.json({ success: false, error: 'A user with this email already exists' }, { status: 400 });
    }

    // Reps stay inactive until their activation payment completes (PayMongo checkout, applied in lib/paymongo-apply).
    // (`notes` was never a field of the rep model, so it was always dropped.)
    void notes;
    const { row } = await createRep({
      firstName,
      lastName,
      email,
      phone: phone ?? '',
      company: company || '',
      territory: territory || '',
      products: products || [],
      status: 'inactive',
      isActivated: false,
      paymentStatus: 'pending',
      tenantIds: [tenantId],
    });
    const representative = await getClinicRep(tenantId, row.id);

    return NextResponse.json({
      success: true,
      data: representative ? repForClinic(representative, tenantId) : null,
      message: 'Medical representative created successfully',
    }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating medical representative:', error);
    if (pgError(error)?.code === UNIQUE_VIOLATION) {
      return NextResponse.json({ success: false, error: 'Medical representative with this email already exists' }, { status: 400 });
    }
    return NextResponse.json({ success: false, error: 'Failed to create medical representative' }, { status: 500 });
  }
}
