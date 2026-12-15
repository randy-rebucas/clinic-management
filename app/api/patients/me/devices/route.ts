import { NextRequest, NextResponse } from 'next/server';
import { deviceDoc, registerPatientDevice, revokePatientDevice } from '@/lib/data/devices';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { jsonObject } from '@/lib/api/validate';

/**
 * POST /api/patients/me/devices
 * Registers (or updates) the calling patient's mobile device for push
 * delivery. Called on app launch / after login and whenever the Expo push
 * token rotates.
 *
 * A device (deviceId) or push token is registered to one patient at a time: any other patient's
 * registration of the same deviceId or pushToken is revoked, so a shared or handed-down phone
 * stops receiving the previous patient's notifications. A clinic-scoped session (`tid`)
 * records that clinic on the device, and pushes about other clinics skip it.
 *
 * Body: { deviceId, platform: 'ios' | 'android', pushToken?, appVersion? }
 */
export async function POST(request: NextRequest) {
  const session = await verifyPatientAuth(request, { profile: 'ignore', allowPendingPasswordChange: true });
  if (!session) return patientAuthError(request);

  let body: Record<string, any>;
  try {
    body = jsonObject(await request.json());
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid request format' }, { status: 400 });
  }

  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 200) : '';
  const platform = body.platform === 'ios' || body.platform === 'android' ? body.platform : null;
  const pushToken = typeof body.pushToken === 'string' ? body.pushToken.trim().slice(0, 500) || undefined : undefined;
  const appVersion = typeof body.appVersion === 'string' ? body.appVersion.trim().slice(0, 50) : undefined;

  if (!deviceId || !platform) {
    return NextResponse.json(
      { success: false, error: 'deviceId and platform ("ios" | "android") are required' },
      { status: 400 }
    );
  }

  try {
    // One account per device / push token: anyone else's registration of either is revoked.
    const device = deviceDoc(
      await registerPatientDevice(session.patientId, { deviceId, platform, pushToken, appVersion, tenantId: session.tid ?? null })
    );

    logger.info('Patient mobile device registered', { patientId: session.patientId, deviceId, platform });

    return NextResponse.json({ success: true, data: device });
  } catch (error) {
    logger.error('Error registering patient mobile device', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to register device' }, { status: 500 });
  }
}

/**
 * DELETE /api/patients/me/devices?deviceId=...
 * Unregisters a device — used for "log out this device" / app uninstall
 * cleanup. Marks the device revoked rather than deleting, to retain the
 * audit trail of what was ever registered.
 */
export async function DELETE(request: NextRequest) {
  const session = await verifyPatientAuth(request, { profile: 'ignore', allowPendingPasswordChange: true });
  if (!session) return patientAuthError(request);

  const deviceId = request.nextUrl.searchParams.get('deviceId')?.trim();
  if (!deviceId) {
    return NextResponse.json({ success: false, error: 'deviceId query parameter is required' }, { status: 400 });
  }

  try {
    if (!(await revokePatientDevice(session.patientId, deviceId))) {
      return NextResponse.json({ success: false, error: 'Device not found' }, { status: 404 });
    }

    logger.info('Patient mobile device revoked', { patientId: session.patientId, deviceId });

    return NextResponse.json({ success: true, message: 'Device unregistered' });
  } catch (error) {
    logger.error('Error revoking patient mobile device', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to unregister device' }, { status: 500 });
  }
}
