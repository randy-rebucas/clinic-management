import { NextRequest, NextResponse } from 'next/server';
import { chatContacts } from '@/lib/data/chat';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { SUPPORT_CONTACT, type ChatUser } from '@/lib/messaging';

/** Active staff in the caller's clinic they can start a conversation with, and MyClinicSoft Support. */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  try {
    const q = (request.nextUrl.searchParams.get('q') || '').trim().slice(0, 100);
    const users = await chatContacts(tenantId, session.userId, q, 25);

    const contacts: ChatUser[] = users.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.roleLabel || u.roleName || '',
    }));
    // Support is always reachable: first when browsing, and when the search names it.
    const needle = q.toLowerCase();
    const support = !needle || SUPPORT_CONTACT.name.toLowerCase().includes(needle) || 'help'.startsWith(needle);
    return NextResponse.json({ success: true, data: support ? [SUPPORT_CONTACT, ...contacts] : contacts });
  } catch (error: any) {
    console.error('Error fetching contacts:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch contacts' }, { status: 500 });
  }
}
