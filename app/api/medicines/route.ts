import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { createMedicine, listMedicines, medicineNamed } from '@/lib/data/medicines';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createAuditLog } from '@/lib/audit';
import { isMedicineForm, unitOf } from '@/lib/medicines';
import { medicineCreateSchema } from './schema';

/**
 * GET: the medicines list, for the pickers (prescription form, stock items) and searches.
 * `active=false` lists medicines taken off the list, `active=all` both; anything else what is
 * on it. `form` narrows by form (it used to be sent and ignored). At most 100, by name.
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  try {
    const searchParams = request.nextUrl.searchParams;
    const form = searchParams.get('form');
    const medicines = await listMedicines(ctx.tenantId, {
      active: searchParams.get('active'),
      category: searchParams.get('category'),
      form: isMedicineForm(form) ? form : null,
      search: searchParams.get('search')?.trim().slice(0, 100),
    });

    return NextResponse.json({ success: true, data: medicines });
  } catch (error: any) {
    console.error('Error fetching medicines:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch medicines' },
      { status: 500 }
    );
  }
}

/**
 * POST: add a medicine. Needs medicines:write (administrators always). The unit is read from
 * the strength; a name already on file (on or off the list) is refused with its id. Audited.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session } = ctx;

  const permissionCheck = await requirePermission(session, 'medicines', 'write');
  if (permissionCheck) return permissionCheck;

  const parsed = await parseBody(request, medicineCreateSchema);
  if (isValidationError(parsed)) return parsed;
  const body: Record<string, unknown> = { ...parsed.data, unit: unitOf(parsed.data.strength) };
  for (const key of ['genericName', 'standardDosage', 'standardFrequency', 'duration', 'schedule'] as const) {
    if (body[key] === '') delete body[key];
  }
  if (!parsed.data.controlledSubstance) delete body.schedule;

  try {
    const existing = await medicineNamed(ctx.tenantId, parsed.data.name);
    if (existing) {
      return NextResponse.json(
        {
          success: false,
          error: existing.active
            ? `${existing.name} is already on the list.`
            : `${existing.name} was taken off the list. Put it back instead of adding it again.`,
          existingId: existing.id,
        },
        { status: 409 }
      );
    }

    const medicine = await createMedicine(ctx.tenantId, body);

    await createAuditLog({
      userId: session.userId,
      userEmail: session.email,
      userRole: session.role,
      tenantId: ctx.tenantId,
      action: 'create',
      resource: 'medicine',
      resourceId: String(medicine._id),
      description: `Added ${medicine.name} (${medicine.strength}) to the medicines list`,
    });

    return NextResponse.json({
      success: true,
      data: medicine,
      message: 'Medicine created successfully'
    }, { status: 201 });
  } catch (error: any) {
    console.error('Error creating medicine:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create medicine' },
      { status: 500 }
    );
  }
}
