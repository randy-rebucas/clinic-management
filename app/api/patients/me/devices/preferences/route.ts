import { NextRequest, NextResponse } from 'next/server';
import { patientDevicePrefs, setPatientDevicePrefs } from '@/lib/data/devices';
import { PUSH_CATEGORIES, type PushCategory } from '@/lib/push-categories';
import logger from '@/lib/logger';
import { patientAuthError, verifyPatientAuth } from '@/app/lib/patient-auth';
import { jsonObject } from '@/lib/api/validate';

/**
 * GET /api/patients/me/devices/preferences?deviceId=...
 * Which push categories this device receives. Unset categories are on.
 *
 * Response data: { appointments, labResults, queue, messages, billing, prescriptions, followUps } (booleans)
 */
export async function GET(request: NextRequest) {
  const session = await verifyPatientAuth(request, { profile: 'ignore' });
  if (!session) return patientAuthError(request);

  const deviceId = request.nextUrl.searchParams.get('deviceId')?.trim();
  if (!deviceId) {
    return NextResponse.json({ success: false, error: 'deviceId query parameter is required' }, { status: 400 });
  }

  try {
    const prefs = await patientDevicePrefs(session.patientId, deviceId);
    if (!prefs) {
      return NextResponse.json({ success: false, error: 'Device not found', code: 'DEVICE_NOT_FOUND' }, { status: 404 });
    }
    return NextResponse.json({ success: true, data: prefs });
  } catch (error) {
    logger.error('Error reading patient push preferences', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to load notification settings' }, { status: 500 });
  }
}

/**
 * PATCH /api/patients/me/devices/preferences
 * Turns push categories on or off for one device. Only the categories sent change.
 * The device must already be registered (POST /api/patients/me/devices).
 *
 * Body: { deviceId, appointments?, labResults?, queue?, messages?, billing?, prescriptions?, followUps? } (booleans)
 * Response data: the full preferences after the change.
 */
export async function PATCH(request: NextRequest) {
  const session = await verifyPatientAuth(request, { profile: 'ignore' });
  if (!session) return patientAuthError(request);

  let body: Record<string, unknown>;
  try {
    body = jsonObject(await request.json());
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid request format' }, { status: 400 });
  }

  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 200) : '';
  if (!deviceId) {
    return NextResponse.json({ success: false, error: 'deviceId is required' }, { status: 400 });
  }

  const set: Partial<Record<PushCategory, boolean>> = {};
  for (const category of PUSH_CATEGORIES) {
    const value = body[category];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      return NextResponse.json({ success: false, error: `${category} must be true or false` }, { status: 400 });
    }
    set[category] = value;
  }
  if (!Object.keys(set).length) {
    return NextResponse.json(
      { success: false, error: `Send at least one of: ${PUSH_CATEGORIES.join(', ')}` },
      { status: 400 }
    );
  }

  try {
    const prefs = await setPatientDevicePrefs(session.patientId, deviceId, set);
    if (!prefs) {
      return NextResponse.json({ success: false, error: 'Device not found', code: 'DEVICE_NOT_FOUND' }, { status: 404 });
    }

    logger.info('Patient push preferences updated', {
      patientId: session.patientId,
      deviceId,
      ...Object.fromEntries(Object.entries(set).map(([k, v]) => [`pushPrefs.${k}`, v])),
    });
    return NextResponse.json({ success: true, data: prefs });
  } catch (error) {
    logger.error('Error updating patient push preferences', error as Error);
    return NextResponse.json({ success: false, error: 'Failed to save notification settings' }, { status: 500 });
  }
}
