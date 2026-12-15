import { NextResponse } from 'next/server';
import { noteTemplateUse } from '@/lib/data/clinical-templates';
import { requireTenantSession, isTenantSessionError, isValidId } from '@/lib/api/tenant-session';

/**
 * POST /api/clinical-templates/:id/use — count a use, so favourites rise to the top.
 * Any template the caller can see (own or shared). Starter templates are not counted.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const { id } = await params;
  if (!isValidId(id)) return NextResponse.json({ success: true });

  await noteTemplateUse(tenantId, id, session.userId);
  return NextResponse.json({ success: true });
}
