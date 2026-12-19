import { NextRequest, NextResponse } from 'next/server';
import { getRepVisitSettingsRaw, saveRepVisitSettings } from '@/lib/data/settings';
import { isAdmin, refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { repVisitSettingsSchema, normalizeRepVisitSettings } from '@/lib/rep-visit-rules';

/** GET /api/rep-visits/settings — the clinic's rep visiting hours (admins). */
export async function GET() {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    if (!isAdmin(ctx.session)) return refuseAccess(ctx.session, 'Admin access required', 'medical-representatives');
    return NextResponse.json({ success: true, data: normalizeRepVisitSettings(await getRepVisitSettingsRaw(ctx.tenantId)) });
  } catch (error) {
    console.error('Get rep visit settings error:', error);
    return NextResponse.json({ success: false, error: 'Failed to load rep visiting hours' }, { status: 500 });
  }
}

/**
 * PUT /api/rep-visits/settings — save them (admins). Visits already approved stay as they are;
 * new requests follow the new hours.
 */
export async function PUT(request: NextRequest) {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;
    if (!isAdmin(ctx.session)) return refuseAccess(ctx.session, 'Admin access required', 'medical-representatives', 'write');
    const parsed = await parseBody(request, repVisitSettingsSchema);
    if (isValidationError(parsed)) return parsed;
    if (parsed.data.enabled && !parsed.data.windows.length) {
      return NextResponse.json({ success: false, error: 'Add at least one visiting window before turning rep booking on.' }, { status: 400 });
    }

    // The settings row normally exists (made at onboarding); this creates it if not.
    await saveRepVisitSettings(ctx.tenantId, parsed.data);
    return NextResponse.json({ success: true, data: parsed.data, message: 'Rep visiting hours saved' });
  } catch (error) {
    console.error('Save rep visit settings error:', error);
    return NextResponse.json({ success: false, error: 'Failed to save rep visiting hours' }, { status: 500 });
  }
}
