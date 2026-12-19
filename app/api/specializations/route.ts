import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { serialize } from '@/lib/db/serialize';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { createSpecialization, findSpecializationByNameCI, listActiveSpecializations } from '@/lib/data/specializations';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError, zShortText } from '@/lib/api/validate';

const specializationCreateSchema = z.object({
  // A record id is never a specialty's name (see doctors/_lib/doctor-input.ts).
  name: zShortText.min(1).refine((v) => !/^[a-f0-9]{24}$/i.test(v.trim()), 'Type the specialty’s name'),
  description: z.string().trim().max(2000).optional(),
  category: zShortText.optional(),
  active: z.boolean().optional(),
});

/**
 * GET /api/specializations
 *
 * Fetch all active medical specializations.
 * Specializations are global and shared across all tenants.
 *
 * Query Parameters:
 * - category: Filter by category (optional)
 * - search: Search by name (optional)
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  try {
    const { searchParams } = new URL(request.url);
    const category = searchParams.get('category');
    const search = searchParams.get('search');

    // Specializations are global (not tenant-scoped)
    const specializations = (
      await listActiveSpecializations({ category: category?.slice(0, 200) || undefined, search: search?.slice(0, 100) || undefined })
    ).map(serialize);

    return NextResponse.json({
      success: true,
      data: specializations,
      count: specializations.length
    });
  } catch (error) {
    console.error('Error fetching specializations:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch specializations' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/specializations
 *
 * Create a new specialization. Requires admin privileges.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  if (!isAdmin(ctx.session)) {
    return refuseAccess(ctx.session, 'Only admins can create specializations');
  }

  const parsed = await parseBody(request, specializationCreateSchema);
  if (isValidationError(parsed)) return parsed;
  const { name, description, category, active = true } = parsed.data;

  try {
    // Global, case-insensitive duplicate check
    const existing = await findSpecializationByNameCI(name);
    if (existing) {
      return NextResponse.json(
        { success: false, error: 'Specialization already exists' },
        { status: 400 }
      );
    }

    const specialization = serialize(await createSpecialization({ name, description, category, active }));

    return NextResponse.json(
      { success: true, data: specialization },
      { status: 201 }
    );
  } catch (error: any) {
    console.error('Error creating specialization:', error);
    if (pgError(error)?.code === UNIQUE_VIOLATION) {
      return NextResponse.json(
        { success: false, error: 'Specialization already exists' },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { success: false, error: 'Failed to create specialization' },
      { status: 500 }
    );
  }
}
