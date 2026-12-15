import { NextRequest, NextResponse } from 'next/server';
import { deviceDoc, registerUserDevice, revokeUserDevice } from '@/lib/data/devices';
import logger from '@/lib/logger';
import { requireRepSession, isRepSessionError } from '../_lib/rep-session';
import { readJson } from '@/lib/api/validate';

/**
 * POST /api/medical-representatives/devices
 * Registers (or updates) the signed-in rep's mobile device for push delivery. Call after
 * sign-in and whenever the Expo push token rotates.
 *
 * Body: { deviceId, platform: 'ios' | 'android', pushToken?, appVersion? }
 */
export async function POST(request: NextRequest) {
  const rep = await requireRepSession();
  if (isRepSessionError(rep)) return rep;

  let body: Record<string, any>;
  try {
    body = await readJson(request);
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid request format' }, { status: 400 });
  }

  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 200) : '';
  const platform = body.platform === 'ios' || body.platform === 'android' ? body.platform : null;
  const pushToken = typeof body.pushToken === 'string' ? body.pushToken.trim().slice(0, 500) : undefined;
  const appVersion = typeof body.appVersion === 'string' ? body.appVersion.trim().slice(0, 50) : undefined;

  if (!deviceId || !platform) {
    return NextResponse.json(
      { success: false, error: 'deviceId and platform ("ios" | "android") are required' },
      { status: 400 }
    );
  }

  try {
    // A device is signed in to one account at a time: other users' registrations of it, and of
    // the same push token under another rep or deviceId (a reinstall), are dropped.
    const device = deviceDoc(
      await registerUserDevice(rep.session.userId, {
        deviceId,
        platform,
        pushToken,
        appVersion,
        tenantId: rep.owner.tenantId,
      })
    );

    logger.info('Medical representative mobile device registered', { userId: rep.session.userId, deviceId, platform });

    return NextResponse.json({ success: true, data: device });
  } catch (error) {
    logger.error('Error registering medical representative mobile device', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to register device' }, { status: 500 });
  }
}

/**
 * DELETE /api/medical-representatives/devices?deviceId=...
 * Unregisters a device from push (sign-out on that device, uninstall cleanup).
 */
export async function DELETE(request: NextRequest) {
  const rep = await requireRepSession();
  if (isRepSessionError(rep)) return rep;

  const deviceId = request.nextUrl.searchParams.get('deviceId')?.trim();
  if (!deviceId) {
    return NextResponse.json({ success: false, error: 'deviceId query parameter is required' }, { status: 400 });
  }

  try {
    if (!(await revokeUserDevice(rep.session.userId, deviceId))) {
      return NextResponse.json({ success: false, error: 'Device not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, message: 'Device unregistered' });
  } catch (error) {
    logger.error('Error revoking medical representative mobile device', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to unregister device' }, { status: 500 });
  }
}
