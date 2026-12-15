import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { activeClinicIds } from '@/lib/data/chat';
import { createAnnouncement, setAnnouncementReach } from '@/lib/data/support';
import { parseBody, isValidationError, zObjectId } from '@/lib/api/validate';
import { requirePlatformApi, isPlatformError } from '@/lib/platform-auth';
import { notifyStaff } from '@/lib/notify';

/** Clinics one announcement may reach; beyond this, send in batches by plan or region. */
const MAX_CLINICS = 2000;

const SendSchema = z.object({
  title: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(2000),
  priority: z.enum(['normal', 'high', 'urgent']).default('normal'),
  audience: z.enum(['admins', 'all-staff']),
  /** Leave empty for every active clinic. */
  tenantIds: z.array(zObjectId).max(MAX_CLINICS).default([]),
  // A path inside the clinic app, e.g. /admin/subscription
  actionUrl: z.string().max(500).regex(/^\/(?![/\\])/, 'Use a path inside the app, like /admin/subscription').optional(),
});

/**
 * POST /api/platform/notifications — the platform team notifies clinics (maintenance, new
 * features, billing notices). In-app for the chosen staff of each clinic, pushed to devices
 * unless the priority is normal and the audience is everyone.
 */
export async function POST(request: NextRequest) {
  const admin = await requirePlatformApi();
  if (isPlatformError(admin)) return admin;
  const parsed = await parseBody(request, SendSchema);
  if (isValidationError(parsed)) return parsed;
  const b = parsed.data;

  const tenants = await activeClinicIds(b.tenantIds, MAX_CLINICS + 1);
  if (!tenants.length) return NextResponse.json({ success: false, error: 'No active clinic matches.' }, { status: 400 });
  if (tenants.length > MAX_CLINICS) {
    return NextResponse.json({ success: false, error: `One announcement can reach ${MAX_CLINICS} clinics. Choose clinics.` }, { status: 400 });
  }

  // The record first, so each notification can carry its id (read counts on the Notify page).
  const id = await createAnnouncement({
    title: b.title,
    message: b.message,
    priority: b.priority,
    audience: b.audience,
    tenantIds: b.tenantIds,
    actionUrl: b.actionUrl,
    sentByEmail: admin.email,
  });

  let recipients = 0;
  let clinics = 0;
  try {
    for (const t of tenants) {
      const r = await notifyStaff({
        tenantId: t,
        audience: b.audience === 'admins' ? { roles: ['admin', 'owner'] } : { allStaff: true },
        type: 'announcement',
        title: b.title,
        message: b.message,
        priority: b.priority,
        actionUrl: b.actionUrl,
        sender: { kind: 'platform', name: 'MyClinicSoft' },
        // An everyday note to every staff member stays in the app; anything flagged is pushed.
        push: b.priority !== 'normal' || b.audience === 'admins',
        metadata: { platformAnnouncement: true, announcementId: id },
      });
      recipients += r.recipients;
      if (r.recipients) clinics++;
    }
  } finally {
    // Also after a failure part-way, so the record says how far it got.
    await setAnnouncementReach(id, clinics, recipients);
  }

  return NextResponse.json({ success: true, data: { id, clinics, recipients } }, { status: 201 });
}
