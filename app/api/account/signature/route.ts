import { NextRequest, NextResponse } from 'next/server';
import { verifySession, type SessionPayload } from '@/app/lib/dal';
import { unauthorizedResponse } from '@/app/lib/auth-helpers';
import { getDoctorSignature, setDoctorSignature } from '@/lib/data/doctors';
import { getDb } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { isHexId } from '@/lib/db/ids';
import { eq } from 'drizzle-orm';
import { createAuditLog } from '@/lib/audit';
import { getClientIp } from '@/lib/middleware/rate-limit';
import { parseSignatureImage } from '@/lib/doctor-signature';
import { readJson } from '@/lib/api/validate';

/**
 * The signed-in doctor's own signature, printed on documents they issue.
 * Only the doctor can set it: an administrator setting someone else's signature
 * would let them sign in that doctor's name.
 */

async function ownDoctorId(userId: string): Promise<string | null> {
  if (!isHexId(userId)) return null;
  const [row] = await getDb().select({ id: users.doctorProfileId }).from(users).where(eq(users.id, userId)).limit(1);
  return row?.id ?? null;
}

const notADoctor = () =>
  NextResponse.json({ success: false, error: 'Only doctors have a signature on file.' }, { status: 403 });

/** GET /api/account/signature → { image: string | null, updatedAt: string | null } */
export async function GET() {
  const session = await verifySession();
  if (!session) return unauthorizedResponse();
  const doctorId = await ownDoctorId(session.userId);
  if (!doctorId) return notADoctor();

  const signature = await getDoctorSignature(doctorId);
  return NextResponse.json({
    success: true,
    data: {
      image: signature?.image ?? null,
      updatedAt: signature?.updatedAt ? signature.updatedAt.toISOString() : null,
    },
  });
}

/** PUT /api/account/signature  Body: { image: "data:image/png;base64,…" } */
export async function PUT(request: NextRequest) {
  const session = await verifySession();
  if (!session) return unauthorizedResponse();
  const doctorId = await ownDoctorId(session.userId);
  if (!doctorId) return notADoctor();

  const body = await readJson(request).catch(() => null);
  const parsed = parseSignatureImage(body?.image);
  if (!parsed.ok) return NextResponse.json({ success: false, error: parsed.error }, { status: 400 });

  const updatedAt = (await setDoctorSignature(doctorId, parsed.image))!;
  await audit(request, session, doctorId, 'Saved own signature');

  return NextResponse.json({ success: true, data: { image: parsed.image, updatedAt: updatedAt.toISOString() } });
}

/** DELETE /api/account/signature — stop signing documents automatically. */
export async function DELETE(request: NextRequest) {
  const session = await verifySession();
  if (!session) return unauthorizedResponse();
  const doctorId = await ownDoctorId(session.userId);
  if (!doctorId) return notADoctor();

  await setDoctorSignature(doctorId, null);
  await audit(request, session, doctorId, 'Removed own signature');
  return NextResponse.json({ success: true, data: { image: null, updatedAt: null } });
}

function audit(
  request: NextRequest,
  session: SessionPayload,
  doctorId: string,
  description: string
) {
  return createAuditLog({
    userId: session.userId,
    userEmail: session.email,
    userRole: session.role,
    tenantId: session.tenantId,
    action: 'update',
    resource: 'doctor',
    resourceId: doctorId,
    description,
    ipAddress: getClientIp(request.headers),
    userAgent: request.headers.get('user-agent') ?? undefined,
  });
}
