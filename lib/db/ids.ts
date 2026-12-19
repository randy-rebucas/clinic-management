import { ObjectId } from 'bson';
import { char } from 'drizzle-orm/pg-core';

/**
 * IDs stay 24-character ObjectId hex strings after the move to Postgres. Migrated rows keep
 * their Mongo _id; new rows get a fresh ObjectId. That keeps foreign keys, URLs, isValidId
 * checks and the mobile apps (rep visits.tsx 24-hex check, eMCR reminder keys) unchanged.
 */

const HEX24 = /^[a-f\d]{24}$/i;

export function newId(): string {
  return new ObjectId().toHexString();
}

export function isHexId(value: unknown): value is string {
  return typeof value === 'string' && HEX24.test(value);
}

/** Primary key column: char(24), defaulting to a new ObjectId hex. */
export const idPk = () =>
  char('id', { length: 24 }).primaryKey().$defaultFn(newId);

/** Foreign-key column holding another row's 24-hex id. Add .references() at the call site. */
export const idRef = (name: string) => char(name, { length: 24 });

/** Any id value a caller may hold: a hex string, or an object that prints as one (old ObjectIds). */
export type IdLike = string | { toString(): string };
