import 'server-only';

import { and, asc, count, desc, eq, or, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { pgError, UNIQUE_VIOLATION } from '@/lib/db/errors';
import { clinicalTemplates, users } from '@/lib/db/schema';

/**
 * Clinical templates (`clinical_templates`): visit and prescription templates and text phrases.
 * Replaces models/ClinicalTemplate. Rows come back in the shape `toDTO`
 * (app/api/clinical-templates/_lib/shared.ts) reads: `_id`, and `ownerId` as `{ _id, name }`.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);

export type ClinicalTemplateRow = typeof clinicalTemplates.$inferSelect;
type TemplateInsert = typeof clinicalTemplates.$inferInsert;
export type TemplateKind = ClinicalTemplateRow['kind'];

export interface TemplateDoc {
  _id: string;
  kind: TemplateKind;
  name: string;
  specialty?: string;
  shared: boolean;
  ownerId: { _id: string; name?: string };
  shortcut?: string;
  text?: string;
  visit?: ClinicalTemplateRow['visit'];
  medications?: ClinicalTemplateRow['medications'];
  usageCount: number;
  lastUsedAt?: Date;
}

function templateDoc(r: ClinicalTemplateRow, ownerName: string | null): TemplateDoc {
  return {
    _id: r.id,
    kind: r.kind,
    name: r.name,
    ...(r.specialty ? { specialty: r.specialty } : {}),
    shared: r.shared,
    ownerId: { _id: r.ownerId, ...(ownerName !== null ? { name: ownerName } : {}) },
    ...(r.shortcut ? { shortcut: r.shortcut } : {}),
    ...(r.text !== null ? { text: r.text } : {}),
    ...(r.visit ? { visit: r.visit } : {}),
    ...(r.medications ? { medications: r.medications } : {}),
    usageCount: r.usageCount,
    ...(r.lastUsedAt ? { lastUsedAt: r.lastUsedAt } : {}),
  };
}

/** The user's own templates and those shared in the clinic. */
const visibleTo = (userId: string) => or(eq(clinicalTemplates.ownerId, hex(userId) ?? ''), eq(clinicalTemplates.shared, true));
/** The owner may edit their template; an administrator may also edit shared ones. */
const editableBy = (userId: string, admin: boolean) => (admin ? visibleTo(userId) : eq(clinicalTemplates.ownerId, hex(userId) ?? ''));

/** Templates the user can see (of a kind), most used first, then by name. */
export async function listTemplates(tenantId: string, userId: string, kind: TemplateKind | undefined, limit = 500, db: DbOrTx = getDb()): Promise<TemplateDoc[]> {
  const rows = await db
    .select({ t: clinicalTemplates, owner: users.name })
    .from(clinicalTemplates)
    .leftJoin(users, eq(users.id, clinicalTemplates.ownerId))
    .where(and(eq(clinicalTemplates.tenantId, hex(tenantId)!), visibleTo(userId), kind ? eq(clinicalTemplates.kind, kind) : undefined))
    .orderBy(desc(clinicalTemplates.usageCount), asc(clinicalTemplates.name))
    .limit(limit);
  return rows.map((r) => templateDoc(r.t, r.owner));
}

export async function countOwnTemplates(tenantId: string, userId: string, db: DbOrTx = getDb()): Promise<number> {
  const [{ n }] = await db
    .select({ n: count() })
    .from(clinicalTemplates)
    .where(and(eq(clinicalTemplates.tenantId, hex(tenantId)!), eq(clinicalTemplates.ownerId, hex(userId) ?? '')));
  return n;
}

/** Thrown when a phrase shortcut is already one of the owner's. */
export class DuplicateShortcutError extends Error {
  constructor() {
    super('Duplicate phrase shortcut');
    this.name = 'DuplicateShortcutError';
  }
}

const isDuplicateShortcut = (error: unknown) => {
  const e = pgError(error);
  return e?.code === UNIQUE_VIOLATION && e.constraint === 'clinical_templates_tenant_owner_shortcut_uq';
};

export type NewTemplate = Pick<TemplateInsert, 'kind' | 'name' | 'specialty' | 'shared' | 'shortcut' | 'text' | 'visit' | 'medications'>;

/** A new template of the user's. Throws DuplicateShortcutError for a phrase shortcut they already use. */
export async function createTemplate(tenantId: string, userId: string, values: NewTemplate, db: DbOrTx = getDb()): Promise<TemplateDoc> {
  try {
    const [row] = await db
      .insert(clinicalTemplates)
      .values({ ...values, id: newId(), tenantId: hex(tenantId)!, ownerId: hex(userId)! })
      .returning();
    return templateDoc(row, null);
  } catch (error) {
    if (isDuplicateShortcut(error)) throw new DuplicateShortcutError();
    throw error;
  }
}

/** A template the user may edit, with its owner's name. */
export async function getEditableTemplate(tenantId: string, id: string, userId: string, admin: boolean, db: DbOrTx = getDb()): Promise<TemplateDoc | null> {
  const tid = hex(tenantId);
  const rid = hex(id);
  if (!tid || !rid) return null;
  const [row] = await db
    .select({ t: clinicalTemplates, owner: users.name })
    .from(clinicalTemplates)
    .leftJoin(users, eq(users.id, clinicalTemplates.ownerId))
    .where(and(eq(clinicalTemplates.tenantId, tid), eq(clinicalTemplates.id, rid), editableBy(userId, admin)))
    .limit(1);
  return row ? templateDoc(row.t, row.owner) : null;
}

/** Save changed fields. Throws DuplicateShortcutError for a phrase shortcut the owner already uses. */
export async function updateTemplate(
  tenantId: string,
  id: string,
  values: Partial<Pick<TemplateInsert, 'name' | 'specialty' | 'shared' | 'shortcut' | 'text' | 'visit' | 'medications'>>,
  db: DbOrTx = getDb()
): Promise<void> {
  try {
    await db
      .update(clinicalTemplates)
      .set({ ...values, updatedAt: new Date() })
      .where(and(eq(clinicalTemplates.tenantId, hex(tenantId)!), eq(clinicalTemplates.id, hex(id)!)));
  } catch (error) {
    if (isDuplicateShortcut(error)) throw new DuplicateShortcutError();
    throw error;
  }
}

/** Delete a template the user may edit; the deleted template with its owner's name, or null. */
export async function deleteEditableTemplate(tenantId: string, id: string, userId: string, admin: boolean, db: DbOrTx = getDb()): Promise<TemplateDoc | null> {
  const found = await getEditableTemplate(tenantId, id, userId, admin, db);
  if (!found) return null;
  const rows = await db
    .delete(clinicalTemplates)
    .where(and(eq(clinicalTemplates.tenantId, hex(tenantId)!), eq(clinicalTemplates.id, found._id), editableBy(userId, admin)))
    .returning({ id: clinicalTemplates.id });
  return rows.length ? found : null;
}

/** Count a use of a template the user can see. */
export async function noteTemplateUse(tenantId: string, id: string, userId: string, db: DbOrTx = getDb()): Promise<void> {
  const tid = hex(tenantId);
  const rid = hex(id);
  if (!tid || !rid) return;
  await db
    .update(clinicalTemplates)
    .set({ usageCount: sql`${clinicalTemplates.usageCount} + 1`, lastUsedAt: new Date() })
    .where(and(eq(clinicalTemplates.tenantId, tid), eq(clinicalTemplates.id, rid), visibleTo(userId)));
}
