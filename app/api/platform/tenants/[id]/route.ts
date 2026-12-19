import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { tenantAccountState, updateTenantAccount } from '@/lib/data/subscriptions';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { isValidId, notFound } from '@/lib/api/tenant-session';
import { requirePlatformApi, isPlatformError } from '@/lib/platform-auth';
import { createAuditLog } from '@/lib/audit';
import { clearTenantCache } from '@/lib/tenant';

const DAY = 24 * 60 * 60 * 1000;

const PatchSchema = z
  .object({
    /** Suspend locks the clinic out (every staff session ends); active restores it. */
    status: z.enum(['active', 'suspended']).optional(),
    /** Push the current period's end out by this many days (trial extension, goodwill). */
    extendDays: z.number().int().min(1).max(365).optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .refine((b) => b.status !== undefined || b.extendDays !== undefined, { message: 'Nothing to change' });

/** PATCH /api/platform/tenants/:id — platform admin changes to one clinic. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformApi();
  if (isPlatformError(admin)) return admin;
  const { id } = await params;
  if (!isValidId(id)) return notFound('Clinic');

  const parsed = await parseBody(request, PatchSchema);
  if (isValidationError(parsed)) return parsed;
  const { status, extendDays, reason } = parsed.data;

  const tenant = await tenantAccountState(id);
  if (!tenant) return notFound('Clinic');

  const set: { status?: 'active' | 'suspended'; expiresAt?: Date; reopen?: boolean } = {};
  const changes: Array<{ field: string; oldValue?: unknown; newValue?: unknown }> = [];

  if (status && status !== tenant.status) {
    set.status = status;
    changes.push({ field: 'status', oldValue: tenant.status, newValue: status });
  }
  if (extendDays) {
    const current = tenant.expiresAt;
    const from = current && current.getTime() > Date.now() ? current : new Date();
    const next = new Date(from.getTime() + extendDays * DAY);
    set.expiresAt = next;
    if (tenant.subscriptionStatus === 'expired') set.reopen = true;
    changes.push({ field: 'subscription.expiresAt', oldValue: current?.toISOString() ?? null, newValue: next.toISOString() });
  }

  if (changes.length) {
    // Suspending ends every session in the clinic; sign-in is refused while it is not active.
    await updateTenantAccount(id, set);
    clearTenantCache();
    await createAuditLog({
      userEmail: admin.email,
      userRole: 'platform-admin',
      tenantId: id,
      action: 'update',
      resource: 'settings',
      resourceId: id,
      changes,
      description: `Platform admin ${admin.email} changed the clinic account${reason ? `: ${reason}` : ''}`,
      metadata: { platform: true },
    });
  }

  return NextResponse.json({ success: true, data: { changed: changes.map((c) => c.field) } });
}
