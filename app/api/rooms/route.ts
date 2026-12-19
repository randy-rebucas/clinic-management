import { NextRequest, NextResponse } from 'next/server';
import { RoomNameTakenError, createRoom, listRooms, roomDoc, type RoomStatus } from '@/lib/data/rooms';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createAuditLog } from '@/lib/audit';
import { isRoomType } from '@/lib/rooms';
import { roomCreateSchema } from './schema';

/**
 * GET: the clinic's rooms, by name. `roomType`, `status`, and `available=true` (open rooms,
 * including ones once marked "occupied" by hand) narrow it. Needs rooms:read (doctors, nurses
 * and the front desk have it).
 */
export async function GET(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'rooms', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const searchParams = request.nextUrl.searchParams;
    const roomType = searchParams.get('roomType');
    const status = searchParams.get('status');

    let statuses: RoomStatus[] | undefined;
    if (status === 'maintenance' || status === 'unavailable') statuses = [status];
    if (status === 'available' || searchParams.get('available') === 'true') statuses = ['available', 'occupied'];

    const rooms = (await listRooms(ctx.tenantId, { roomType: isRoomType(roomType) ? roomType : undefined, statuses })).map(roomDoc);

    return NextResponse.json({ success: true, data: rooms });
  } catch (error) {
    console.error('Error fetching rooms:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch rooms' }, { status: 500 });
  }
}

/** POST: add a room. Blank optional fields are left off. Audited. */
export async function POST(request: NextRequest) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'rooms', 'write');
  if (permissionCheck) return permissionCheck;

  const parsed = await parseBody(request, roomCreateSchema);
  if (isValidationError(parsed)) return parsed;
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined && value !== '') input[key] = value;

  try {
    const room = roomDoc(await createRoom(ctx.tenantId, { ...(input as { name: string }), status: (input.status as RoomStatus) ?? 'available' }));

    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'create',
      resource: 'room',
      resourceId: String(room._id),
      description: `Added the room ${room.name}`,
    });

    return NextResponse.json({ success: true, data: room, message: 'Room added' }, { status: 201 });
  } catch (error) {
    console.error('Error creating room:', error);
    if (error instanceof RoomNameTakenError) {
      return NextResponse.json({ success: false, error: `There is already a room called ${String(input.name)}.` }, { status: 409 });
    }
    return NextResponse.json({ success: false, error: 'Failed to add the room' }, { status: 500 });
  }
}
