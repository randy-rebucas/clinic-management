import { NextRequest, NextResponse } from 'next/server';
import { verifySession } from '@/app/lib/dal';
import { unauthorizedResponse } from '@/app/lib/auth-helpers';
import { getUserSummary } from '@/lib/data/users';

export async function GET() {
  const session = await verifySession();

  if (!session) {
    return unauthorizedResponse();
  }

  try {
    const row = await getUserSummary(session.userId);
    if (!row) {
      return NextResponse.json(
        { success: false, error: 'User not found' },
        { status: 404 }
      );
    }

    const user = {
      _id: row.id,
      name: row.name,
      email: row.email,
      tenantId: row.tenantId,
      status: row.status,
      lastLogin: row.lastLogin,
      createdAt: row.createdAt,
      role: row.roleName || 'user',
    };
    // The visit screens read `data`; `user` is the older key.
    return NextResponse.json({ success: true, data: user, user });
  } catch (error) {
    console.error('Error fetching user:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch user' },
      { status: 500 }
    );
  }
}

