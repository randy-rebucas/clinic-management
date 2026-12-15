import { NextRequest, NextResponse } from 'next/server';
import { getOwnRepDoc } from '@/lib/data/reps';
import { revokeUserDevice } from '@/lib/data/devices';
import { deleteSession, revokeSessionToken, revokeUserSessions } from '@/app/lib/dal';
import { findRefreshTokenSubject, readRefreshTokenFromBody, revokeRefreshToken } from '@/app/lib/refresh-tokens';
import {
  requireRepSession,
  isRepSessionError,
  repOwnProfile,
} from '../_lib/rep-session';

/**
 * GET /api/medical-representatives/session
 * The signed-in medical representative's profile.
 */
export async function GET(request: NextRequest) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;

    const doc = await getOwnRepDoc(rep.owner);

    if (!doc) {
      return NextResponse.json(
        { success: false, error: 'Medical representative not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      data: repOwnProfile(doc),
    });
  } catch (error: any) {
    console.error('Get medical representative session error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/medical-representatives/session[?all=true][&deviceId=...]
 * Sign out. Clears the session cookie and revokes the Bearer token the request came with;
 * `all=true` revokes every token and cookie issued to this rep ("sign out everywhere").
 * `deviceId` also unregisters that device from push. Optional JSON body `{ refreshToken }`
 * revokes the app's refresh token; it also proves who the device belongs to, so the device is
 * unregistered even after the access token expired.
 */
export async function DELETE(request: NextRequest) {
  try {
    const all = request.nextUrl.searchParams.get('all') === 'true';
    const deviceId = request.nextUrl.searchParams.get('deviceId')?.trim();
    const refreshToken = await readRefreshTokenFromBody(request);
    // Identify the holder before the token is revoked: it is the proof of identity once the
    // access token has expired. Unregistering one's own device from push needs nothing more.
    const tokenOwner =
      refreshToken && deviceId && !all ? await findRefreshTokenSubject(refreshToken, 'user').catch(() => null) : null;
    // Signing out everywhere (or a device without that proof) needs a live access token. Check it
    // before revoking the refresh token: on a 401 the app refreshes with that token and retries,
    // which would fail on a token this very request had just revoked.
    let rep: Awaited<ReturnType<typeof requireRepSession>> | null = null;
    if (all || (deviceId && !tokenOwner)) {
      rep = await requireRepSession();
      if (isRepSessionError(rep)) return rep;
    }
    if (refreshToken) await revokeRefreshToken(refreshToken, 'user');

    if (tokenOwner && deviceId) {
      await revokeUserDevice(tokenOwner.subjectId, deviceId);
    } else if (rep) {
      if (deviceId) await revokeUserDevice(rep.session.userId, deviceId);
      if (all) await revokeUserSessions(rep.session.userId);
    }

    // The app's Bearer token ends here too, so a copy of it stops working.
    const authHeader = request.headers.get('authorization') ?? '';
    if (authHeader.startsWith('Bearer ')) {
      await revokeSessionToken(authHeader.slice(7).trim()).catch((error) => console.error('Error revoking rep token:', error));
    }

    // deleteSession expires the cookie with its original domain, so a cross-subdomain cookie is removed too.
    await deleteSession();

    return NextResponse.json({
      success: true,
      message: all ? 'Signed out on every device' : 'Logged out successfully',
    });
  } catch (error: any) {
    console.error('Logout error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
