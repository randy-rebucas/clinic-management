/**
 * API response shaping for Postgres rows, so clients keep seeing what Mongoose `.lean()` gave them:
 * the primary key as `_id` (string), and dates as ISO strings once JSON-encoded.
 *
 * Only the top-level `id` is renamed. Nested objects from joins are serialized by the caller with
 * the same function, so each level stays explicit.
 */

type WithId = { id: string };

export type Serialized<T extends WithId> = Omit<T, 'id'> & { _id: string };

export function serialize<T extends WithId>(row: T): Serialized<T> {
  const { id, ...rest } = row;
  return { _id: id, ...rest } as Serialized<T>;
}

export function serializeMany<T extends WithId>(rows: T[]): Serialized<T>[] {
  return rows.map(serialize);
}

export function serializeOrNull<T extends WithId>(row: T | null | undefined): Serialized<T> | null {
  return row ? serialize(row) : null;
}
