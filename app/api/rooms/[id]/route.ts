import { NextRequest, NextResponse } from 'next/server';
import { RoomNameTakenError, deleteRoom, getRoom, roomDoc, roomHasQueueHistory, updateRoom, type RoomValues } from '@/lib/data/rooms';
import { requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { createAuditLog } from '@/lib/audit';
import { ROOM_STATUS, roomStatusOf } from '@/lib/rooms';
import { ROOM_CLEARABLE, roomUpdateSchema } from '../schema';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'rooms', 'read');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Room');

    const room = await getRoom(ctx.tenantId, id);
    if (!room) return notFound('Room');

    return NextResponse.json({ success: true, data: roomDoc(room) });
  } catch (error) {
    console.error('Error fetching room:', error);
    return NextResponse.json({ success: false, error: 'Failed to fetch room' }, { status: 500 });
  }
}

/**
 * PUT: change a room. Blank optional fields are removed (the old form wrote floor 1, capacity 4
 * and "Main Building" onto rooms that had none, and nothing could be cleared). Audited with the
 * old and new values.
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'rooms', 'write');
  if (permissionCheck) return permissionCheck;

  const { id } = await params;
  if (!isValidId(id)) return notFound('Room');

  const parsed = await parseBody(request, roomUpdateSchema);
  if (isValidationError(parsed)) return parsed;

  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value === undefined) continue;
    set[key] = (ROOM_CLEARABLE as readonly string[]).includes(key) && (value === '' || value === null) ? null : value;
  }

  try {
    const saved = await updateRoom(ctx.tenantId, id, set as RoomValues);
    if (!saved) return notFound('Room');
    const before = roomDoc(saved.before) as Record<string, unknown>;
    const after = roomDoc(saved.after) as Record<string, unknown>;
    const room = after;

    const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const changes = Object.keys(set)
      .filter((field) => !same(before[field], after[field]))
      .map((field) => ({ field, oldValue: before[field] ?? null, newValue: after[field] ?? null }));
    if (changes.length) {
      const status = changes.find((c) => c.field === 'status');
      await createAuditLog({
        userId: ctx.session.userId,
        userEmail: ctx.session.email,
        userRole: ctx.session.role,
        tenantId: ctx.tenantId,
        action: 'update',
        resource: 'room',
        resourceId: String(room._id),
        description: status
          ? `Marked ${room.name} ${ROOM_STATUS[roomStatusOf(status.newValue)].label.toLowerCase()} (was ${ROOM_STATUS[roomStatusOf(status.oldValue)].label.toLowerCase()})`
          : `Changed ${room.name}: ${changes.map((c) => c.field).join(', ')}`,
        changes,
      });
    }

    return NextResponse.json({ success: true, data: room, message: 'Room saved' });
  } catch (error) {
    console.error('Error updating room:', error);
    if (error instanceof RoomNameTakenError) {
      return NextResponse.json({ success: false, error: `There is already a room called ${String(set.name)}.` }, { status: 409 });
    }
    return NextResponse.json({ success: false, error: 'Failed to save the room' }, { status: 500 });
  }
}

/**
 * DELETE: remove a room added by mistake. A room the queue has ever used is kept (those visits
 * point to it); close it instead.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;

  const permissionCheck = await requirePermission(ctx.session, 'rooms', 'write');
  if (permissionCheck) return permissionCheck;

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Room');

    const room = await getRoom(ctx.tenantId, id);
    if (!room) return notFound('Room');

    if (await roomHasQueueHistory(ctx.tenantId, room.id)) {
      return NextResponse.json(
        { success: false, error: `${room.name} has been used for patients, so it’s kept for their records. Mark it closed instead.` },
        { status: 409 }
      );
    }

    await deleteRoom(ctx.tenantId, room.id);

    await createAuditLog({
      userId: ctx.session.userId,
      userEmail: ctx.session.email,
      userRole: ctx.session.role,
      tenantId: ctx.tenantId,
      action: 'delete',
      resource: 'room',
      resourceId: room.id,
      description: `Removed the room ${room.name}`,
    });

    return NextResponse.json({ success: true, data: {}, message: 'Room removed' });
  } catch (error) {
    console.error('Error deleting room:', error);
    return NextResponse.json({ success: false, error: 'Failed to remove the room' }, { status: 500 });
  }
}
