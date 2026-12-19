import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

function hasNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  if (Array.isArray(value)) return value.some(hasNul);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([k, v]) => k.includes('\u0000') || hasNul(v));
}

function withoutNul(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\u0000', '');
  if (Array.isArray(value)) return value.map(withoutNul);
  if (!value || typeof value !== 'object') return value;
  // fromEntries defines own properties, so a "__proto__" key stays a plain key.
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.replaceAll('\u0000', ''), withoutNul(v)]));
}

/** Parsed JSON with NUL characters taken out of its strings and keys: Postgres text and jsonb refuse them. */
export function stripNul<T>(value: T): T {
  return hasNul(value) ? (withoutNul(value) as T) : value;
}

/** `request.json()` without NUL characters. Read JSON bodies with this (or parseBody), not `request.json()`. */
export async function readJson(request: { json(): Promise<any> }): Promise<any> {
  return stripNul(await request.json());
}

/**
 * Parse and validate a JSON request body against a zod schema.
 * Unknown keys are stripped (zod's default), which prevents mass assignment of
 * fields such as tenantId, password, status or totals.
 *
 * Returns the parsed data, or a 400 NextResponse that the caller should return.
 */
export async function parseBody<T extends z.ZodType>(
  request: NextRequest | Request,
  schema: T
): Promise<{ data: z.infer<T> } | NextResponse> {
  let raw: unknown;
  try {
    raw = await readJson(request);
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    return NextResponse.json(
      {
        success: false,
        error: 'Validation failed',
        issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      { status: 400 }
    );
  }
  return { data: result.data };
}

export function isValidationError<T>(value: { data: T } | NextResponse): value is NextResponse {
  return value instanceof NextResponse;
}

/** Common field schemas. */
export const zObjectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
export const zEmail = z.string().trim().toLowerCase().email().max(254);

/** Names that would shadow built-in object behaviour if used as a key ("constructor", "__proto__"…). */
const RESERVED_KEYS = new Set([...Object.getOwnPropertyNames(Object.prototype), '__proto__', 'prototype']);

/** True for a free-form key safe to store: not a built-in name, no "." and no leading "$". */
export function isSafeRecordKey(key: string): boolean {
  return !!key && !RESERVED_KEYS.has(key) && !key.includes('.') && !key.startsWith('$');
}

/** Key schema for z.record over user-chosen names (exam sections, custom identifiers…). */
export const zRecordKey = (max: number) => z.string().max(max).refine(isSafeRecordKey, 'Invalid field name');
export const zPhone = z.string().trim().min(7).max(20).regex(/^[+0-9 ()-]+$/, 'Invalid phone number');
export const zShortText = z.string().trim().max(200);
export const zLongText = z.string().max(20000);
export const zMoney = z.number().finite().min(0).max(100_000_000);
/**
 * A single-line name. Line breaks are refused, including U+2028/9, which `^` in a multiline
 * RegExp also treats as a new line: names are written into line-based notes that code reads back.
 */
export const zPersonName = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u, 'Invalid name');
/** A yyyy-MM-dd date that exists. `new Date('2026-02-31')` would quietly roll over into March. */
export const zIsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date').refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return !isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, 'Invalid date');

/**
 * Reject anything that isn't a plain string. Use when a value from the request goes
 * into a Mongo filter, so `{ "$ne": null }` style operator injection is impossible.
 */
export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Escape a user-supplied string for safe use inside a RegExp / $regex. */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Round a currency amount to centavos. */
export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * A parsed JSON request body as a plain object. `request.json()` happily returns `null`, an
 * array or a primitive for a valid-JSON body, and `body.field` on `null` then throws a TypeError
 * (a 500). Throws for anything but an object so the caller's existing `try { body =
 * jsonObject(await request.json()) } catch { 400 }` treats it like malformed JSON.
 */
export function jsonObject<T extends object = Record<string, unknown>>(value: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Request body must be a JSON object');
  }
  return stripNul(value) as T;
}
