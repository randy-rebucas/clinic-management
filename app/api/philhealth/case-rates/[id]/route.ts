import { NextRequest, NextResponse } from 'next/server';
import { caseRateDoc, getCaseRateRow, updateCaseRate } from '@/lib/data/payers';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createAuditLog } from '@/lib/audit';
import { caseRateUpdateSchema } from '../schema';

/** PUT: change a case rate. Claims already priced keep their amounts; mark a rate inactive to retire it. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const permissionCheck = await requirePermission(ctx.session, 'invoices', 'write');
  if (permissionCheck) return permissionCheck;
  const { id } = await params;
  if (!isValidId(id)) return notFound('Case rate');
  const parsed = await parseBody(request, caseRateUpdateSchema);
  if (isValidationError(parsed)) return parsed;
  try {
    const current = await getCaseRateRow(ctx.tenantId, id);
    if (!current) return notFound('Case rate');
    const next = { ...current, ...parsed.data };
    if ((next.hciShare ?? 0) + (next.pfShare ?? 0) > next.amount + 0.005) {
      return NextResponse.json({ success: false, error: 'The facility and professional-fee shares add up to more than the case rate.' }, { status: 400 });
    }
    const updated = await updateCaseRate(ctx.tenantId, id, parsed.data);
    if (!updated) return notFound('Case rate');
    const row = caseRateDoc(updated, true);
    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'update',
      resource: 'philhealth',
      resourceId: id,
      description: `Changed PhilHealth case rate ${row.code}: ${Object.keys(parsed.data).join(', ')}`,
    });
    return NextResponse.json({ success: true, data: row });
  } catch (error: any) {
    if (pgError(error)?.code === UNIQUE_VIOLATION) return NextResponse.json({ success: false, error: 'Another case rate already has that code.' }, { status: 409 });
    console.error('Error updating case rate:', error);
    return NextResponse.json({ success: false, error: 'Failed to save the case rate' }, { status: 500 });
  }
}
