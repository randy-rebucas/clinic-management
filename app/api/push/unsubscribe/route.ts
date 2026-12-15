import { NextRequest, NextResponse } from 'next/server';
import { verifySession } from '@/app/lib/dal';
import { isHexId } from '@/lib/db/ids';
import { removePushSubscriptions } from '@/lib/data/notifications';
import { asString, readJson } from '@/lib/api/validate';

export async function POST(request: NextRequest) {
  const session = await verifySession();
  if (!session || !isHexId(session.userId)) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    let body: unknown = {};
    try {
      body = await readJson(request);
    } catch {
      body = {};
    }
    const endpoint = asString((body as { endpoint?: unknown } | null)?.endpoint);

    // One subscription by endpoint, or all of this user's.
    await removePushSubscriptions(session.userId, endpoint || undefined);

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('[Push] Unsubscribe error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to remove subscription' },
      { status: 500 }
    );
  }
}
