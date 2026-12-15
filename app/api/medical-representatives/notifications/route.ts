import { NextRequest, NextResponse } from 'next/server';
import { getOwnRepDoc, getOwnRepRow, updateRep } from '@/lib/data/reps';
import { requireRepSession, isRepSessionError, repOwnProfile } from '../_lib/rep-session';
import { readJson } from '@/lib/api/validate';

/**
 * PUT /api/medical-representatives/notifications
 * Update notification preferences for medical representative
 */
export async function PUT(request: NextRequest) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;

    let body;
    try {
      body = await readJson(request);
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid request body' },
        { status: 400 }
      );
    }

    const medicalRep = await getOwnRepRow(rep.owner);

    if (!medicalRep) {
      return NextResponse.json(
        { success: false, error: 'Medical representative not found' },
        { status: 404 }
      );
    }

    await updateRep(medicalRep.id, {
      notificationsEnabled: typeof body?.notificationsEnabled === 'boolean' ? body.notificationsEnabled : undefined,
      emailNotifications: typeof body?.emailNotifications === 'boolean' ? body.emailNotifications : undefined,
    });

    const doc = await getOwnRepDoc(rep.owner);
    const result = doc ? repOwnProfile(doc) : null;

    return NextResponse.json({
      success: true,
      message: 'Notification preferences updated',
      data: result,
    });
  } catch (error: any) {
    console.error('Update notifications error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
