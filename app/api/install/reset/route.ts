import { NextRequest, NextResponse } from 'next/server';
import { safeEqual } from '@/lib/cron-auth';
import { anyClinicExists, wipeAllTables } from '@/lib/data/install-reset';

/**
 * Reset database: empty every table (except the specialty list and the platform's configuration).
 * WARNING: This will delete all data in the database
 *
 * Requires Authorization: Bearer <INSTALL_SECRET> in every environment (also enforced in
 * proxy.ts); without INSTALL_SECRET configured the route is disabled.
 *
 * Once any clinic exists the reset is refused: it deletes every tenant's data, so a leaked
 * secret must not be enough. INSTALL_ALLOW_RESET=true lifts the lock for a deliberate wipe.
 */
export async function POST(request: NextRequest) {
  const installSecret = process.env.INSTALL_SECRET;
  if (!installSecret) {
    return NextResponse.json({ success: false, error: 'Install routes are disabled' }, { status: 403 });
  }
  if (!safeEqual(request.headers.get('authorization') ?? '', `Bearer ${installSecret}`)) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    if (process.env.INSTALL_ALLOW_RESET !== 'true' && (await anyClinicExists())) {
      return NextResponse.json(
        { success: false, error: 'Reset is locked because clinics already exist. Set INSTALL_ALLOW_RESET=true to wipe on purpose.' },
        { status: 409 }
      );
    }

    try {
      // One transaction: either every table is emptied or none is.
      const deletionResults = await wipeAllTables();
      const totalDeleted = Object.values(deletionResults).reduce((sum, count) => sum + count, 0);
      return NextResponse.json({
        success: true,
        message: 'Database reset successfully',
        results: deletionResults,
        totalDeleted,
      });
    } catch (error) {
      console.error('Error resetting database:', error);
      return NextResponse.json({ success: false, error: 'Failed to reset database' }, { status: 500 });
    }
  } catch (error) {
    console.error('Install reset failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to connect to database' }, { status: 500 });
  }
}
