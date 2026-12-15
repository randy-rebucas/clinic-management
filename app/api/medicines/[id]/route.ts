import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { getMedicine, medicineDoc, medicineNamed, retireMedicine, updateMedicine } from '@/lib/data/medicines';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createAuditLog } from '@/lib/audit';
import { unitOf } from '@/lib/medicines';
import { medicineUpdateSchema } from '../schema';

/** Optional text fields that a blank value removes. */
const CLEARABLE = ['genericName', 'standardDosage', 'standardFrequency', 'duration', 'schedule'] as const;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Medicine');

    const medicine = await getMedicine(ctx.tenantId, id);
    if (!medicine) return notFound('Medicine');

    return NextResponse.json({ success: true, data: medicine });
  } catch (error: any) {
    console.error('Error fetching medicine:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch medicine' },
      { status: 500 }
    );
  }
}

/**
 * PUT: change a medicine (medicines:write). Blank optional fields are removed, the unit follows
 * the strength, and turning "controlled" off clears the schedule. `active: true` puts a medicine
 * back on the list; taking it off is DELETE. Audited with old and new values. Prescriptions
 * already written keep what they were written with.
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'medicines', 'write');
  if (permissionCheck) return permissionCheck;

  const { id } = await params;
  if (!isValidId(id)) return notFound('Medicine');

  const parsed = await parseBody(request, medicineUpdateSchema);
  if (isValidationError(parsed)) return parsed;
  const input: Record<string, unknown> = { ...parsed.data };
  if (typeof input.strength === 'string') input.unit = unitOf(input.strength);
  if (input.controlledSubstance === false) input.schedule = '';

  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if ((CLEARABLE as readonly string[]).includes(key) && value === '') $unset[key] = '';
    else $set[key] = value;
  }

  try {
    if (!(await getMedicine(ctx.tenantId, id))) return notFound('Medicine');

    if (typeof $set.name === 'string') {
      const clash = await medicineNamed(ctx.tenantId, $set.name, { exceptId: id });
      if (clash) {
        return NextResponse.json(
          { success: false, error: `Another medicine is already called ${clash.name}.`, existingId: clash.id },
          { status: 409 }
        );
      }
    }

    const saved = await updateMedicine(ctx.tenantId, id, $set, Object.keys($unset));
    if (!saved) return notFound('Medicine');

    const before = medicineDoc(saved.before) as Record<string, unknown>;
    const medicine = medicineDoc(saved.after);
    const after = medicine as Record<string, unknown>;
    const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const changes = [...Object.keys($set), ...Object.keys($unset)]
      .filter((field) => field !== 'unit' && !same(before[field], after[field]))
      .map((field) => ({ field, oldValue: before[field] ?? null, newValue: after[field] ?? null }));
    if (changes.length) {
      const reopened = changes.some((c) => c.field === 'active' && c.newValue === true);
      await createAuditLog({
        userId: ctx.session.userId,
        userEmail: ctx.session.email,
        userRole: ctx.session.role,
        tenantId: ctx.tenantId,
        action: 'update',
        resource: 'medicine',
        resourceId: String(medicine._id),
        description: reopened
          ? `Put ${medicine.name} back on the medicines list`
          : `Changed ${medicine.name}: ${changes.map((c) => c.field).join(', ')}`,
        changes,
      });
    }

    return NextResponse.json({
      success: true,
      data: medicine,
      message: 'Medicine updated successfully'
    });
  } catch (error: any) {
    console.error('Error updating medicine:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update medicine' },
      { status: 500 }
    );
  }
}

/**
 * DELETE: take a medicine off the list (medicines:write). It is kept, because prescriptions and
 * stock items point to it, and can be put back with PUT `active: true`. (It used to be deleted
 * outright, leaving those links pointing at nothing.)
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'medicines', 'write');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Medicine');

    const retired = await retireMedicine(ctx.tenantId, id);
    if (retired === 'not-found') return notFound('Medicine');
    if (retired === 'already') {
      return NextResponse.json({ success: false, error: 'This medicine is already off the list.' }, { status: 409 });
    }
    const medicine = medicineDoc(retired);

    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'update',
      resource: 'medicine',
      resourceId: String(medicine._id),
      description: `Took ${medicine.name} off the medicines list`,
      changes: [{ field: 'active', oldValue: true, newValue: false }],
    });

    return NextResponse.json({
      success: true,
      data: medicine,
      message: 'Medicine taken off the list'
    });
  } catch (error: any) {
    console.error('Error taking medicine off the list:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to take the medicine off the list' },
      { status: 500 }
    );
  }
}
