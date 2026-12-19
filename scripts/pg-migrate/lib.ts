/**
 * Shared pieces for the MongoDB -> Postgres copy (scripts/pg-migrate/copy.ts).
 *
 * A transform reads one raw Mongo document (no Mongoose: no defaults, no strict-mode dropping,
 * so the copy sees exactly what is stored) and returns the Postgres rows it becomes. One document
 * can produce rows in several tables: a parent row plus child-table and join-table rows.
 */

import { createHash } from 'crypto';
import type { PgTable } from 'drizzle-orm/pg-core';

export type Doc = Record<string, any>;
export type Out = Array<[PgTable, Record<string, unknown>]>;

export interface Transform {
  /** Mongo collection name, e.g. 'tenants'. */
  collection: string;
  /** Every Postgres table this transform writes to (truncated before a full copy). */
  tables: PgTable[];
  /**
   * Optional: true for a document that is deliberately not copied (e.g. an already-expired
   * short-lived row). copy.ts counts these instead of calling map(); verify.ts expects them absent.
   */
  skip?(doc: Doc): boolean;
  /** Optional: runs once before any map(), to load lookups from Mongo (e.g. which ids are doctors). */
  prepare?(mongo: import('mongoose').mongo.Db): Promise<void>;
  map(doc: Doc): Out;
}

/** Thrown from a transform to reject a whole document; it is logged, not copied. */
export class RejectDoc extends Error {}

/**
 * Collections that are deliberately not copied even when they hold documents.
 * 'repsignups' is the retired RepSignup web sign-up (removed 2026-11-14): no Postgres table.
 */
export const NOT_COPIED = new Set(['repsignups']);

/**
 * Non-empty Mongo collections that no transform reads and that aren't in NOT_COPIED: data the
 * copy would leave behind without a word. copy.ts warns about them; verify.ts fails on them.
 */
export async function uncopiedCollections(
  mongo: import('mongoose').mongo.Db,
  handled: Iterable<string>
): Promise<Array<{ name: string; count: number }>> {
  const known = new Set(handled);
  const out: Array<{ name: string; count: number }> = [];
  for (const c of await mongo.listCollections({}, { nameOnly: true }).toArray()) {
    if (known.has(c.name) || NOT_COPIED.has(c.name) || c.name.startsWith('system.')) continue;
    const count = await mongo.collection(c.name).estimatedDocumentCount();
    if (count > 0) out.push({ name: c.name, count });
  }
  return out;
}

// ---- value helpers: lenient with legacy shapes, strict about what reaches Postgres ----

const HEX24 = /^[a-f\d]{24}$/i;

/** ObjectId (or its hex/string form) -> 24-hex string; anything else -> null. */
export function oid(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return HEX24.test(v) ? v.toLowerCase() : null;
  if (typeof v === 'object') {
    const anyV = v as any;
    if (typeof anyV.toHexString === 'function') return anyV.toHexString();
    if (anyV._id != null) return oid(anyV._id); // populated / embedded ref
  }
  return null;
}

/** Required id: the document's own _id. */
export function docId(doc: Doc): string {
  const id = oid(doc._id);
  if (!id) throw new RejectDoc(`_id is not an ObjectId: ${String(doc._id)}`);
  return id;
}

/**
 * Deterministic id for a child row whose subdocument has no _id (schema `_id: false`), so a
 * re-run (and verify's round trip) produces the same id. kind = the array's name.
 */
export function subId(parentId: string, kind: string, index: number): string {
  return createHash('md5').update(`${parentId}:${kind}:${index}`).digest('hex').slice(0, 24);
}

export function oids(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(oid).filter((x): x is string => !!x))];
}

export function str(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof (v as any).toHexString === 'function') return (v as any).toHexString();
  return null;
}

export function num(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number((v as any)?.toString?.() ?? v); // Decimal128 has toString
  return Number.isFinite(n) ? n : null;
}

export function int(v: unknown): number | null {
  const n = num(v);
  return n == null ? null : Math.round(n);
}

export function bool(v: unknown): boolean | null {
  if (v == null) return null;
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === 1) return true;
  if (v === 'false' || v === 0) return false;
  return null;
}

export function date(v: unknown): Date | null {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v as any);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Plain JSON for jsonb columns: ObjectIds -> hex, Dates -> ISO, Maps -> objects. */
export function json(v: unknown): unknown {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  if (v instanceof Map) return json(Object.fromEntries(v));
  if (Array.isArray(v)) return v.map(json);
  if (typeof v === 'object') {
    const anyV = v as any;
    if (typeof anyV.toHexString === 'function') return anyV.toHexString();
    if (anyV._bsontype === 'Decimal128') return Number(anyV.toString());
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = json(val);
    return out;
  }
  return v;
}

/** Empty object/array -> null, so "nothing stored" stays null instead of {}. */
export function jsonOrNull(v: unknown): unknown {
  const j = json(v);
  if (j == null) return null;
  if (Array.isArray(j) && j.length === 0) return null;
  if (typeof j === 'object' && !Array.isArray(j) && Object.keys(j as object).length === 0) return null;
  return j;
}

export function strArray(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return v.map(str).filter((x): x is string => x != null);
}

export function intArray(v: unknown): number[] | null {
  if (!Array.isArray(v)) return null;
  return v.map(int).filter((x): x is number => x != null);
}

/** createdAt / updatedAt, falling back to the ObjectId's own timestamp. */
export function stamps(doc: Doc): { createdAt: Date; updatedAt: Date } {
  const fromId = typeof doc._id?.getTimestamp === 'function' ? doc._id.getTimestamp() : new Date();
  const createdAt = date(doc.createdAt) ?? fromId;
  return { createdAt, updatedAt: date(doc.updatedAt) ?? createdAt };
}
