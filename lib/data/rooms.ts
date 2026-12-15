import 'server-only';

import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { UNIQUE_VIOLATION, pgError } from '@/lib/db/errors';
import { queues, rooms } from '@/lib/db/schema';

/**
 * Rooms (Postgres). Replaces models/Room for the rooms routes, the rooms page, the queue and
 * the queue board. API shape: Mongoose's lean room, `_id` for `id`, null columns left out.
 */

export type RoomRow = typeof rooms.$inferSelect;
export type RoomType = RoomRow['roomType'];
export type RoomStatus = RoomRow['status'];
export type RoomDoc = Record<string, unknown> & { _id: string; name: string };

/** Another room at this clinic has the name (rooms_tenant_name_uq). */
export class RoomNameTakenError extends Error {
  constructor() {
    super('There is already a room with this name.');
    this.name = 'RoomNameTakenError';
  }
}

export function roomDoc(row: Partial<RoomRow>): RoomDoc {
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    doc[key === 'id' ? '_id' : key] = value;
  }
  return doc as RoomDoc;
}

const lower = (id: string) => id.toLowerCase();

/** The columns the room list and page show (no schedule). */
const LISTED = {
  id: rooms.id,
  name: rooms.name,
  roomNumber: rooms.roomNumber,
  building: rooms.building,
  floor: rooms.floor,
  roomType: rooms.roomType,
  capacity: rooms.capacity,
  equipment: rooms.equipment,
  amenities: rooms.amenities,
  status: rooms.status,
  notes: rooms.notes,
  createdAt: rooms.createdAt,
  updatedAt: rooms.updatedAt,
};
export type ListedRoom = Pick<RoomRow, keyof typeof LISTED>;

/** The clinic's rooms by name, optionally of one type and in some statuses. */
export async function listRooms(
  tenantId: string,
  filter: { roomType?: RoomType; statuses?: RoomStatus[]; limit?: number } = {},
  db: DbOrTx = getDb()
): Promise<ListedRoom[]> {
  const where: SQL[] = [eq(rooms.tenantId, tenantId)];
  if (filter.roomType) where.push(eq(rooms.roomType, filter.roomType));
  if (filter.statuses) where.push(inArray(rooms.status, filter.statuses));
  return db
    .select(LISTED)
    .from(rooms)
    .where(and(...where))
    .orderBy(asc(rooms.name), asc(rooms.id))
    .limit(filter.limit ?? 500);
}

export async function getRoom(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<RoomRow | null> {
  if (!isHexId(lower(id))) return null;
  const [row] = await db
    .select()
    .from(rooms)
    .where(and(eq(rooms.tenantId, tenantId), eq(rooms.id, lower(id))));
  return row ?? null;
}

export async function roomExists(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(lower(id))) return false;
  const [row] = await db
    .select({ id: rooms.id })
    .from(rooms)
    .where(and(eq(rooms.tenantId, tenantId), eq(rooms.id, lower(id))));
  return !!row;
}

export type RoomValues = Partial<Omit<typeof rooms.$inferInsert, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>>;

function nameTaken(error: unknown): boolean {
  const pg = pgError(error);
  return pg?.code === UNIQUE_VIOLATION && pg.constraint === 'rooms_tenant_name_uq';
}

export async function createRoom(tenantId: string, values: RoomValues & { name: string }, db: DbOrTx = getDb()): Promise<RoomRow> {
  try {
    const [row] = await db
      .insert(rooms)
      .values({ ...values, tenantId })
      .returning();
    return row;
  } catch (error) {
    if (nameTaken(error)) throw new RoomNameTakenError();
    throw error;
  }
}

/** Sets the values (null clears an optional one). Returns the room before and after, or null. */
export async function updateRoom(
  tenantId: string,
  id: string,
  set: RoomValues,
  db: DbOrTx = getDb()
): Promise<{ before: RoomRow; after: RoomRow } | null> {
  if (!isHexId(lower(id))) return null;
  try {
    return await db.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(rooms)
        .where(and(eq(rooms.tenantId, tenantId), eq(rooms.id, lower(id))))
        .for('update');
      if (!before) return null;
      if (!Object.keys(set).length) return { before, after: before };
      const [after] = await tx
        .update(rooms)
        .set({ ...set, updatedAt: new Date() })
        .where(eq(rooms.id, before.id))
        .returning();
      return { before, after };
    });
  } catch (error) {
    if (nameTaken(error)) throw new RoomNameTakenError();
    throw error;
  }
}

/** Whether the queue has ever put a patient in this room. */
export async function roomHasQueueHistory(tenantId: string, roomId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db
    .select({ id: queues.id })
    .from(queues)
    .where(and(eq(queues.tenantId, tenantId), eq(queues.roomId, lower(roomId))))
    .limit(1);
  return !!row;
}

export async function deleteRoom(tenantId: string, id: string, db: DbOrTx = getDb()): Promise<boolean> {
  if (!isHexId(lower(id))) return false;
  const rows = await db
    .delete(rooms)
    .where(and(eq(rooms.tenantId, tenantId), eq(rooms.id, lower(id))))
    .returning({ id: rooms.id });
  return rows.length > 0;
}
