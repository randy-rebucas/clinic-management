import { NextResponse } from 'next/server';
import { listServices } from '@/lib/data/services';
import { listDoctorSummaries } from '@/lib/data/doctors';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';

/**
 * GET /api/invoices/form-context
 * What the invoice form picks from: the clinic's active price list and its doctors (for the
 * professional fee). Gated on invoices:write rather than services/doctors:read, because billing
 * staff (accountants) bill doctors' fees without being allowed to browse the doctor directory.
 */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  const permissionCheck = await requirePermission(session, 'invoices', 'write');
  if (permissionCheck) return permissionCheck;

  try {
    const [list, roster] = await Promise.all([
      listServices(tenantId, { limit: 2000 }),
      listDoctorSummaries(tenantId, { statuses: ['active', 'on-leave'], limit: 500 }),
    ]);
    const services = list.map((s) => {
      const out: Record<string, unknown> = { _id: s._id };
      for (const k of ['name', 'code', 'category', 'unitPrice', 'unit', 'vatClass'] as const) if (s[k] !== undefined) out[k] = s[k];
      return out;
    });
    const doctors = roster.map((d) => ({ _id: d.id, firstName: d.firstName, lastName: d.lastName }));
    return NextResponse.json({ success: true, data: { services, doctors } });
  } catch (error) {
    console.error('Error loading invoice form context:', error);
    return NextResponse.json({ success: false, error: 'Failed to load the price list' }, { status: 500 });
  }
}
