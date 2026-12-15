import { NextResponse } from 'next/server';
import { getTenantSubscription } from '@/lib/data/subscriptions';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';

export async function GET() {
  try {
    const ctx = await requireTenantSession();
    if (isTenantSessionError(ctx)) return ctx;

    const tenant = await getTenantSubscription(ctx.tenantId);

    if (!tenant.found) {
      return NextResponse.json(
        { success: false, error: 'Tenant not found', message: 'Tenant not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      data: {
        subscription: tenant.subscription ? pickPlan(tenant.subscription) : null,
      },
    });
  } catch (error) {
    console.error('Error fetching subscription:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch subscription', message: 'Failed to fetch subscription' },
      { status: 500 }
    );
  }
}

/** The fields this route always returned (the payment history and sponsor stay out). */
function pickPlan(sub: NonNullable<Awaited<ReturnType<typeof getTenantSubscription>>['subscription']>) {
  const { plan, status, billingCycle, expiresAt, renewalAt } = sub;
  return Object.fromEntries(Object.entries({ plan, status, billingCycle, expiresAt, renewalAt }).filter(([, v]) => v !== undefined));
}
