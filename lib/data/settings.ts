import 'server-only';

import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { newId, isHexId } from '@/lib/db/ids';
import { settings, settingsDisplayAdFiles } from '@/lib/db/schema';

/**
 * Clinic settings (Postgres). Replaces models/Settings.
 *
 * The API and lib/settings.ts keep the Mongo document's shape: `_id`, `tenantId`, one object per
 * section, `queueSettings.displayAdFiles` (child table settings_display_ad_files) and
 * `repVisitSettings` ({ enabled, openToAllReps } are columns, the rest jsonb).
 * Defaults are merged over the row by lib/settings.ts, as before; old rows have partial sections.
 */

export type SettingsRow = typeof settings.$inferSelect;
export type AdFile = { url: string; bytes: number; uploadedAt: Date };

/** Sections stored as jsonb objects: a partial update merges into them (Mongo's dotted $set). */
const SECTIONS = [
  'appointmentSettings',
  'communicationSettings',
  'billingSettings',
  'queueSettings',
  'generalSettings',
  'integrationSettings',
  'automationSettings',
  'displaySettings',
  'philhealthSettings',
  'birSettings',
] as const;
type Section = (typeof SECTIONS)[number];

/** Plain columns a settings save may replace. */
const PLAIN = [
  'clinicName',
  'clinicAddress',
  'clinicPhone',
  'clinicEmail',
  'clinicWebsite',
  'taxId',
  'licenseNumber',
  'ptr',
  'businessHours',
  'prescriptionDigitalSignatureEnabled',
  'prescriptionPaperSize',
] as const;

/** The settings document as Mongoose `.lean()` gave it (before defaults are merged). */
export type SettingsDoc = Record<string, any> & { _id: string; tenantId: string | null; updatedAt: Date };

const scope = (tenantId: string | null) => (tenantId ? eq(settings.tenantId, tenantId) : isNull(settings.tenantId));

function toDoc(row: SettingsRow, adFiles: AdFile[] | undefined): SettingsDoc {
  const { id, repVisitEnabled, repVisitOpenToAllReps, repVisitSettings, queueSettings, ...rest } = row;
  // A field Mongo lacked is null here; left out, so the defaults merged over the row still apply.
  const present = Object.fromEntries(Object.entries(rest).filter(([k, v]) => v !== null || k === 'tenantId'));
  const doc = { _id: id, ...present } as SettingsDoc;
  if (queueSettings || adFiles?.length) doc.queueSettings = { ...(queueSettings ?? {}), ...(adFiles ? { displayAdFiles: adFiles } : {}) };
  // Mongo had no repVisitSettings until a clinic saved its hours.
  if (repVisitSettings || repVisitEnabled || repVisitOpenToAllReps) {
    doc.repVisitSettings = { ...(repVisitSettings ?? {}), enabled: repVisitEnabled, openToAllReps: repVisitOpenToAllReps };
  }
  return doc;
}

async function adFilesOf(settingsIds: string[], db: DbOrTx): Promise<Map<string, AdFile[]>> {
  const out = new Map<string, AdFile[]>();
  if (!settingsIds.length) return out;
  const rows = await db
    .select()
    .from(settingsDisplayAdFiles)
    .where(inArray(settingsDisplayAdFiles.settingsId, settingsIds))
    .orderBy(settingsDisplayAdFiles.uploadedAt, settingsDisplayAdFiles.id);
  for (const r of rows) {
    const list = out.get(r.settingsId) ?? [];
    list.push({ url: r.url, bytes: r.bytes, uploadedAt: r.uploadedAt });
    out.set(r.settingsId, list);
  }
  return out;
}

/** The clinic's settings document (null tenant: the legacy tenant-less one), or null. */
export async function findSettings(tenantId: string | null, db: DbOrTx = getDb()): Promise<SettingsDoc | null> {
  if (tenantId !== null && !isHexId(tenantId)) return null;
  const [row] = await db.select().from(settings).where(scope(tenantId)).limit(1);
  if (!row) return null;
  return toDoc(row, (await adFilesOf([row.id], db)).get(row.id) ?? []);
}

/** Many clinics' settings documents, keyed by tenant id. Clinics without one are left out. */
export async function findSettingsMany(tenantIds: string[], db: DbOrTx = getDb()): Promise<Map<string, SettingsDoc>> {
  const ids = tenantIds.filter(isHexId);
  const out = new Map<string, SettingsDoc>();
  if (!ids.length) return out;
  const rows = await db.select().from(settings).where(inArray(settings.tenantId, ids));
  const files = await adFilesOf(rows.map((r) => r.id), db);
  for (const row of rows) out.set(row.tenantId!, toDoc(row, files.get(row.id) ?? []));
  return out;
}

export type SettingsValues = Partial<Omit<typeof settings.$inferInsert, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>>;

/**
 * The clinic's settings, created when it has none: from `values`, the rest from the column
 * defaults (the same as lib/settings.ts getDefaultSettings). Two first reads at once both end
 * with the one row (unique per tenant).
 */
export async function ensureSettings(tenantId: string | null, values: SettingsValues = {}, db: DbOrTx = getDb()): Promise<SettingsDoc> {
  await db
    .insert(settings)
    .values({ ...values, id: newId(), tenantId })
    .onConflictDoNothing({ target: settings.tenantId });
  return (await findSettings(tenantId, db))!;
}

/**
 * Save a settings change: plain fields replace, section objects merge into the stored section
 * (so a partial section keeps its siblings). With `unchangedSince`, the save only happens if
 * nobody saved after that time. Returns the new updatedAt, or null when nothing matched.
 */
export async function updateSettings(
  tenantId: string,
  fields: Partial<Record<(typeof PLAIN)[number], unknown>> & Partial<Record<Section, Record<string, unknown>>>,
  options: { unchangedSince?: Date } = {},
  db: DbOrTx = getDb()
): Promise<Date | null> {
  const set: Record<string, unknown> = {};
  for (const key of PLAIN) if (fields[key] !== undefined) set[key] = fields[key];
  for (const key of SECTIONS) {
    const patch = fields[key];
    if (!patch || !Object.keys(patch).length) continue;
    const col = settings[key];
    set[key] = sql`coalesce(${col}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`;
  }
  const conds: SQL[] = [eq(settings.tenantId, tenantId)];
  // Mongo compared the Date it held, in milliseconds; Postgres keeps microseconds.
  if (options.unchangedSince) conds.push(sql`date_trunc('milliseconds', ${settings.updatedAt}) = ${options.unchangedSince.toISOString()}::timestamptz`);
  if (!Object.keys(set).length) {
    const [row] = await db.select({ updatedAt: settings.updatedAt }).from(settings).where(and(...conds)).limit(1);
    return row?.updatedAt ?? null;
  }
  const [row] = await db
    .update(settings)
    .set(set as never)
    .where(and(...conds))
    .returning({ updatedAt: settings.updatedAt });
  return row?.updatedAt ?? null;
}

// ── Waiting-room ad files ────────────────────────────────────────────────────────────────

/** Record an uploaded ad image. Not a settings change: the settings version stays as it is. */
export async function addDisplayAdFile(tenantId: string, file: { url: string; bytes: number }, db: DbOrTx = getDb()): Promise<boolean> {
  const [row] = await db.select({ id: settings.id }).from(settings).where(eq(settings.tenantId, tenantId)).limit(1);
  if (!row) return false;
  await db.insert(settingsDisplayAdFiles).values({ id: newId(), settingsId: row.id, url: file.url, bytes: Math.round(file.bytes) || 0 });
  return true;
}

/** Forget ad images (by URL) the clinic no longer shows. */
export async function removeDisplayAdFiles(tenantId: string, urls: string[], db: DbOrTx = getDb()): Promise<void> {
  if (!urls.length) return;
  await db
    .delete(settingsDisplayAdFiles)
    .where(
      and(
        inArray(settingsDisplayAdFiles.url, urls),
        inArray(settingsDisplayAdFiles.settingsId, db.select({ id: settings.id }).from(settings).where(eq(settings.tenantId, tenantId)))
      )
    );
}

/** Bytes of the clinic's ad images, for storage use. */
export async function displayAdBytes(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`coalesce(sum(${settingsDisplayAdFiles.bytes}), 0)::bigint` })
    .from(settingsDisplayAdFiles)
    .innerJoin(settings, eq(settings.id, settingsDisplayAdFiles.settingsId))
    .where(eq(settings.tenantId, tenantId));
  return Number(row?.n ?? 0);
}

// ── Rep visiting hours ───────────────────────────────────────────────────────────────────

/** The stored repVisitSettings object (raw: normalizeRepVisitSettings validates it), or undefined. */
export async function getRepVisitSettingsRaw(tenantId: string, db: DbOrTx = getDb()): Promise<Record<string, unknown> | undefined> {
  if (!isHexId(tenantId)) return undefined;
  const [row] = await db
    .select({ enabled: settings.repVisitEnabled, open: settings.repVisitOpenToAllReps, rest: settings.repVisitSettings })
    .from(settings)
    .where(eq(settings.tenantId, tenantId))
    .limit(1);
  if (!row || (!row.rest && !row.enabled && !row.open)) return undefined;
  return { ...(row.rest ?? {}), enabled: row.enabled, openToAllReps: row.open };
}

/** Save the clinic's rep visiting hours (creating its settings row if it has none). */
export async function saveRepVisitSettings(
  tenantId: string,
  value: { enabled: boolean; openToAllReps: boolean } & Record<string, unknown>,
  db: DbOrTx = getDb()
): Promise<void> {
  const { enabled, openToAllReps, ...rest } = value;
  const set = { repVisitEnabled: enabled, repVisitOpenToAllReps: openToAllReps, repVisitSettings: rest as never };
  await db
    .insert(settings)
    .values({ id: newId(), tenantId, ...set })
    .onConflictDoUpdate({ target: settings.tenantId, set });
}

/**
 * Clinics that take rep visits, with their raw rep settings and address: all of them (`all`), or
 * those open to every rep plus the ones in `linkedTenantIds`.
 */
export async function listRepBookableSettings(
  options: { all: boolean; linkedTenantIds: string[] },
  db: DbOrTx = getDb()
): Promise<{ tenantId: string; clinicAddress: string | null; repVisitSettings: Record<string, unknown> }[]> {
  const conds: SQL[] = [eq(settings.repVisitEnabled, true), sql`${settings.tenantId} is not null`];
  if (!options.all) {
    const linked = options.linkedTenantIds.filter(isHexId);
    conds.push(or(eq(settings.repVisitOpenToAllReps, true), ...(linked.length ? [inArray(settings.tenantId, linked)] : []))!);
  }
  const rows = await db
    .select({
      tenantId: settings.tenantId,
      clinicAddress: settings.clinicAddress,
      enabled: settings.repVisitEnabled,
      open: settings.repVisitOpenToAllReps,
      rest: settings.repVisitSettings,
    })
    .from(settings)
    .where(and(...conds));
  return rows.map((r) => ({
    tenantId: r.tenantId!,
    clinicAddress: r.clinicAddress,
    repVisitSettings: { ...(r.rest ?? {}), enabled: r.enabled, openToAllReps: r.open },
  }));
}
