import { NextResponse } from 'next/server';
import { tenantIssuedInvoices } from '@/lib/data/platform-invoices';
import { refuseAccess } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';

/** GET /api/subscription/invoices: the clinic's sales invoices from DevCom Digital (admin/owner). */
export async function GET() {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  if (!['admin', 'owner'].includes(ctx.session.role)) return refuseAccess(ctx.session, 'Forbidden', 'subscription', 'read');

  const rows = await tenantIssuedInvoices(ctx.tenantId);
  return NextResponse.json({
    success: true,
    data: rows.map((r) => ({
      id: r._id,
      serialNo: r.serialNo,
      status: r.status,
      plan: r.plan,
      billingCycle: r.billingCycle,
      amount: r.amount,
      currency: r.currency,
      paidAt: r.paidAt,
      issuedAt: r.issuedAt,
      cancelledReason: r.cancelledReason ?? null,
      url: `/api/subscription/invoices/${r._id}`,
    })),
  });
}
