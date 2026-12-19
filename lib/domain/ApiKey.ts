/**
 * ApiKey constants and types, without Mongoose: shared by the Postgres data layer, the routes and
 * models/ApiKey.ts (kept for the Mongo scripts until the cutover copy).
 */

export const API_SCOPES = [
  'patients:read',
  'patients:write',
  'appointments:read',
  'appointments:write',
  'doctors:read',
  'invoices:read',
] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/**
 * A clinic's key for the public REST API (/api/v1). The secret is shown once at creation;
 * only its SHA-256 is stored. `keyId` is the public part of the key, used to look it up.
 */
export interface IApiKey {
  tenantId: string;
  name: string;
  keyId: string;
  secretHash: string;
  /** The first characters of the full key, for recognising it in lists. */
  preview: string;
  scopes: ApiScope[];
  createdBy?: string;
  createdByEmail?: string;
  lastUsedAt?: Date;
  revokedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
