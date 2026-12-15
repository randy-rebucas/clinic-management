import { NextRequest, NextResponse, after } from 'next/server';
import { requireRepSession, isRepSessionError, repOwner } from '../_lib/rep-session';
import { createSupportRequest, repSupportRequests } from '@/lib/data/support';
import { notifyPlatformTeam } from '@/lib/support';
import { supportReference } from '@/lib/platform-console';
import { readJson } from '@/lib/api/validate';

const VALID_CATEGORIES = ['general', 'technical', 'billing', 'account', 'onboarding', 'other'] as const;
type SupportCategory = typeof VALID_CATEGORIES[number];

/**
 * GET /api/medical-representatives/support
 * The rep's own support requests, newest first.
 * Query params: page (default 1), limit (default 20, max 50)
 */
export async function GET(request: NextRequest) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;

    const searchParams = request.nextUrl.searchParams;
    const page = Math.max(1, parseInt(searchParams.get('page') ?? '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get('limit') ?? '20', 10) || 20));

    const { rows: requests, total } = await repSupportRequests(repOwner(rep), page, limit);

    return NextResponse.json({
      success: true,
      data: requests.map((r) => ({ ...r, reference: supportReference(r._id) })),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (error: any) {
    console.error('List support requests error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/medical-representatives/support
 * Submit a support request. Body: { subject, message, category?, email? }
 * `email` (reply-to) defaults to the signed-in rep's email.
 */
export async function POST(request: NextRequest) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;
    const { session } = rep;

    let body: { subject?: unknown; category?: unknown; message?: unknown; email?: unknown };
    try {
      body = await readJson(request);
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid request body. Expected JSON.' },
        { status: 400 }
      );
    }

    const email = typeof body.email === 'string' && body.email.trim() ? body.email.trim() : session.email;
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    const category = typeof body.category === 'string' ? body.category.trim() : 'general';

    if (!email || !subject || !message) {
      return NextResponse.json(
        { success: false, error: 'Email, subject, and message are required.' },
        { status: 400 }
      );
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ success: false, error: 'Invalid email address.' }, { status: 400 });
    }

    if (!VALID_CATEGORIES.includes(category as SupportCategory)) {
      return NextResponse.json({ success: false, error: 'Invalid category.' }, { status: 400 });
    }

    if (subject.length > 200) {
      return NextResponse.json({ success: false, error: 'Subject must be 200 characters or fewer.' }, { status: 400 });
    }

    if (message.length > 5000) {
      return NextResponse.json({ success: false, error: 'Message must be 5000 characters or fewer.' }, { status: 400 });
    }

    const owner = repOwner(rep);
    const { id } = await createSupportRequest({
      ...owner,
      email,
      subject,
      category: category as SupportCategory,
      message,
      source: 'medical-rep',
    });

    // The platform team's list, as for clinic requests and rep replies. Failure never blocks the request.
    after(() => notifyPlatformTeam(id, subject, 'a medical representative account', email, message, true));

    return NextResponse.json({
      success: true,
      message: 'Support request submitted successfully. We will get back to you soon.',
      reference: supportReference(id),
    });
  } catch (error: any) {
    console.error('Support request error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
