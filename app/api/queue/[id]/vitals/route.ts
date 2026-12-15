import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';
import { mergeQueueVitals, queueDoc } from '@/lib/data/queue';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { vitalsSchema } from '@/lib/visit-schema';

const vitalsBodySchema = z.object({ vitals: vitalsSchema });

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'queue', 'update');
  if (permissionCheck) {
    return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) {
      return NextResponse.json({ success: false, error: 'Invalid queue ID' }, { status: 400 });
    }

    const parsed = await parseBody(request, vitalsBodySchema);
    if (isValidationError(parsed)) return parsed;

    // Merged in one statement: existing fields are kept, new ones added or updated.
    const updated = await mergeQueueVitals(ctx.tenantId, id, parsed.data.vitals);
    if (!updated) {
      return NextResponse.json(
        { success: false, error: 'Queue entry not found' },
        { status: 404 }
      );
    }
    const updatedDoc = queueDoc(updated);

    return NextResponse.json({
      success: true,
      data: updatedDoc,
      message: 'Vital signs recorded successfully'
    });
  } catch (error) {
    console.error('Error updating vitals:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update vital signs' },
      { status: 500 }
    );
  }
}
