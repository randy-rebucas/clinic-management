import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { codesWithPrefix, createService, listServices, ServiceCodeTakenError } from '@/lib/data/services';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createAuditLog } from '@/lib/audit';
import { codePrefix, nextCode } from '@/lib/services';
import { SERVICE_CATEGORIES, serviceCreateSchema } from './schema';

/**
 * GET: the price list. `active=false` lists services taken off the list, `active=all` lists
 * both; anything else lists what is on it. (`active=false` used to drop the filter instead, so
 * "Inactive" showed everything and inactive services could never be listed on their own.)
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  try {
    const searchParams = request.nextUrl.searchParams;
    const category = searchParams.get('category');
    const services = await listServices(ctx.tenantId, {
      active: searchParams.get('active'),
      category: category && (SERVICE_CATEGORIES as readonly string[]).includes(category) ? category : null,
      search: searchParams.get('search')?.trim().slice(0, 100),
    });

    return NextResponse.json({ success: true, data: services });
  } catch (error) {
    console.error('Error fetching services:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch services' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'services', 'write');
  if (permissionCheck) return permissionCheck;

  const parsed = await parseBody(request, serviceCreateSchema);
  if (isValidationError(parsed)) return parsed;
  const body: Record<string, unknown> = { ...parsed.data };
  for (const key of ['description', 'type', 'notes', 'unit'] as const) {
    if (body[key] === '') delete body[key];
  }
  const chosenCode = Boolean(parsed.data.code);

  try {
    // A made-up code takes the next number after every code with its prefix, on or off the
    // list; a clash with a code saved at the same moment is retried with the following one.
    for (let attempt = 0; ; attempt++) {
      if (!chosenCode) {
        const taken = await codesWithPrefix(ctx.tenantId, codePrefix(parsed.data.category));
        const code = nextCode(taken, parsed.data.category);
        body.code = attempt === 0 ? code : code.replace(/\d+$/, (n) => String(parseInt(n, 10) + attempt).padStart(3, '0'));
      }
      try {
        const service = await createService(ctx.tenantId, body);
        await createAuditLog({
          userId: ctx.session.userId,
          userEmail: ctx.session.email,
          userRole: ctx.session.role,
          tenantId: ctx.tenantId,
          action: 'create',
          resource: 'service',
          resourceId: String(service._id),
          description: `Added ${service.name} (${service.code}) to the price list at ${service.unitPrice}`,
          metadata: { category: service.category, unitPrice: service.unitPrice },
        });
        return NextResponse.json({
          success: true,
          data: service,
          message: 'Service created successfully'
        }, { status: 201 });
      } catch (error: any) {
        if (error instanceof ServiceCodeTakenError && !chosenCode && attempt < 3) continue;
        throw error;
      }
    }
  } catch (error: any) {
    if (error instanceof ServiceCodeTakenError) {
      return NextResponse.json(
        { success: false, error: `Another service already has the code ${String(body.code)}. Choose a different code, or leave it blank to get one.` },
        { status: 409 }
      );
    }
    console.error('Error creating service:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to create service' },
      { status: 500 }
    );
  }
}
