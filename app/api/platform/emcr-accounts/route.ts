import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isHexId } from '@/lib/db/ids';
import { findEmcrAccount } from '@/lib/data/emcr-accounts';
import { emcrActivationRecord } from '@/lib/data/emcr-vouchers';
import { getFamilyRecord } from '@/lib/data/patient-family';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { requirePlatformApi, isPlatformError } from '@/lib/platform-auth';
import { createAuditLog } from '@/lib/audit';
import { normalizePhone } from '@/lib/phone';
import { activationView, forgetActivationCache, grantActivationManually } from '@/lib/emcr/activation';

/**
 * GET /api/platform/emcr-accounts?phone=09171234567
 * Look up an eMCR account by its phone number (support: "my code didn't work").
 */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformApi();
  if (isPlatformError(admin)) return admin;
  const phone = normalizePhone(request.nextUrl.searchParams.get('phone') ?? '');
  if (!phone) return NextResponse.json({ success: false, error: 'Enter a mobile number.' }, { status: 400 });

  const account = await findEmcrAccount({ phone });
  if (!account) return NextResponse.json({ success: true, data: null });
  const [self, record] = await Promise.all([
    account.selfPatientId ? getFamilyRecord(account.selfPatientId) : null,
    emcrActivationRecord(account._id),
  ]);
  return NextResponse.json({
    success: true,
    data: {
      id: account._id,
      phone: account.phone,
      holder: self ? `${self.firstName ?? ''} ${self.lastName ?? ''}`.trim() : null,
      dependents: account.dependents?.length ?? 0,
      activation: activationView(account),
      history: (record?.history ?? []).map((h) => ({
        // A voucher code with no batch was bought online (/voucher).
        source: h.source === 'code' && !h.batchId ? 'online' : h.source,
        plan: h.plan,
        days: h.days,
        at: h.at,
        expiresAt: h.expiresAt,
        by: h.by ?? null,
        ref: h.source === 'manual' ? (h.ref ?? null) : null,
      })),
      createdAt: record?.createdAt ?? null,
    },
  });
}

const GrantSchema = z
  .object({
    accountId: z.string().refine((v) => isHexId(v)),
    days: z.number().int().min(1).max(3 * 366),
    plan: z.enum(['basic', 'plus']).default('basic'),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

/**
 * POST /api/platform/emcr-accounts
 * Body: { accountId, days, plan?, reason }
 * Grant eMCR days by hand (a voucher paid for but lost, a complaint). Audited.
 */
export async function POST(request: NextRequest) {
  const admin = await requirePlatformApi();
  if (isPlatformError(admin)) return admin;
  const parsed = await parseBody(request, GrantSchema);
  if (isValidationError(parsed)) return parsed;
  const body = parsed.data;

  const updated = await grantActivationManually(body.accountId, {
    days: body.days,
    plan: body.plan,
    by: admin.email,
    ref: body.reason,
  });
  if (!updated) return NextResponse.json({ success: false, error: 'Account not found' }, { status: 404 });
  forgetActivationCache();
  await createAuditLog({
    userEmail: admin.email,
    userRole: 'platform-admin',
    action: 'update',
    resource: 'settings',
    description: `eMCR: ${body.days} days granted by hand to account ${body.accountId}: ${body.reason}`,
    metadata: { platform: true, emcrAccount: body.accountId },
  });
  return NextResponse.json({ success: true, data: { activation: activationView(updated) } });
}
