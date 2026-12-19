import { NextRequest, NextResponse } from 'next/server';
import { hmoDoc, updateHmo } from '@/lib/data/payers';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createAuditLog } from '@/lib/audit';
import { hmoUpdateSchema } from '../schema';

/**
 * PUT: change an HMO. Renaming it renames its claims not yet paid, so reports keep grouping them
 * together. HMOs are never deleted (claims point at them); mark one inactive instead.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const permissionCheck = await requirePermission(ctx.session, 'invoices', 'write');
  if (permissionCheck) return permissionCheck;

  const { id } = await params;
  if (!isValidId(id)) return notFound('HMO');
  const parsed = await parseBody(request, hmoUpdateSchema);
  if (isValidationError(parsed)) return parsed;

  try {
    const row = await updateHmo(ctx.tenantId, id, parsed.data);
    if (!row) return notFound('HMO');
    const hmo = hmoDoc(row);
    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'update',
      resource: 'hmo',
      resourceId: id,
      description: `Changed ${hmo.name} in the HMO list: ${Object.keys(parsed.data).join(', ')}`,
    });
    return NextResponse.json({ success: true, data: hmo });
  } catch (error: any) {
    if (pgError(error)?.code === UNIQUE_VIOLATION) return NextResponse.json({ success: false, error: 'Another HMO already has that name.' }, { status: 409 });
    console.error('Error updating HMO:', error);
    return NextResponse.json({ success: false, error: 'Failed to save the HMO' }, { status: 500 });
  }
}
