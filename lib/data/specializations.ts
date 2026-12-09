import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { likeExact, likeText } from '@/lib/db/search';
import { specializations } from '@/lib/db/schema';

/**
 * The specialty catalogue (Postgres). Global: shared by every clinic, no tenant_id.
 * Replaces models/Specialization for /api/specializations and the doctor forms.
 */

export type Specialization = typeof specializations.$inferSelect;
export type SpecializationRef = { id: string; name: string; description: string | null; category: string | null };

const OBJECT_ID = /^[a-f0-9]{24}$/i;

export async function listActiveSpecializations(
  filter: { category?: string; search?: string } = {},
  db: DbOrTx = getDb()
): Promise<Pick<Specialization, 'id' | 'name' | 'description' | 'category' | 'active'>[]> {
  const conds: SQL[] = [eq(specializations.active, true)];
  if (filter.category) conds.push(eq(specializations.category, filter.category));
  if (filter.search) conds.push(sql`${specializations.name} ilike ${likeText(filter.search)}`);
  return db
    .select({
      id: specializations.id,
      name: specializations.name,
      description: specializations.description,
      category: specializations.category,
      active: specializations.active,
    })
    .from(specializations)
    .where(and(...conds))
    .orderBy(asc(specializations.name));
}

export async function getSpecialization(id: string, db: DbOrTx = getDb()): Promise<Specialization | null> {
  if (!isHexId(id)) return null;
  const [row] = await db.select().from(specializations).where(eq(specializations.id, id)).limit(1);
  return row ?? null;
}

/** A specialty with this name, case ignored. */
export async function findSpecializationByNameCI(name: string, db: DbOrTx = getDb()): Promise<Specialization | null> {
  const [row] = await db
    .select()
    .from(specializations)
    .where(sql`${specializations.name} ilike ${likeExact(name)}`)
    .limit(1);
  return row ?? null;
}

export async function createSpecialization(
  values: { name: string; description?: string; category?: string; active?: boolean },
  db: DbOrTx = getDb()
): Promise<Specialization> {
  const [row] = await db
    .insert(specializations)
    .values({ id: newId(), name: values.name, description: values.description, category: values.category, active: values.active ?? true })
    .returning();
  return row;
}

/** Names by id, for the ids given. */
export async function specializationNames(ids: unknown[], db: DbOrTx = getDb()): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter(isHexId))];
  if (!wanted.length) return new Map();
  const rows = await db
    .select({ id: specializations.id, name: specializations.name })
    .from(specializations)
    .where(inArray(specializations.id, wanted));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * The specialty a name stands for. An older doctor form sent the specialty's id in the name
 * field, and each save stored that id as the name of a new specialty, so a name may be an id
 * (or a chain of them, see scripts/fix-specialization-names.ts): those are followed back to the
 * real one. Null when an id leads nowhere.
 */
async function specialtyByName(name: string, db: DbOrTx): Promise<Specialization | null> {
  const [byName] = await db.select().from(specializations).where(eq(specializations.name, name)).limit(1);
  let spec: Specialization | null = byName ?? null;
  if (!spec && !OBJECT_ID.test(name)) return null;
  if (!spec) spec = await getSpecialization(name.toLowerCase(), db);
  for (let hops = 0; spec && OBJECT_ID.test(spec.name) && hops < 10; hops++) {
    spec = await getSpecialization(spec.name.toLowerCase(), db);
  }
  return spec && !OBJECT_ID.test(spec.name) ? spec : null;
}

/**
 * Resolve `specialization` (a name) to a specialty id, creating it if needed.
 * Input that already carries `specializationId` keeps it.
 */
export async function resolveSpecialization<T extends { specialization?: string; specializationId?: string }>(
  input: T,
  db: DbOrTx = getDb()
): Promise<Omit<T, 'specialization'> | { error: string }> {
  const { specialization, ...rest } = input;
  if (specialization !== undefined && !rest.specializationId) {
    const name = specialization.trim();
    if (!name) return { error: 'Specialization is required' };
    let spec = await specialtyByName(name, db);
    if (!spec) {
      if (OBJECT_ID.test(name)) return { error: 'Choose the specialty from the list, or type its name' };
      // Another request may add the same name meanwhile; the unique index keeps one.
      await db
        .insert(specializations)
        .values({ id: newId(), name, active: true, category: 'Specialty' })
        .onConflictDoNothing({ target: specializations.name });
      spec = await specialtyByName(name, db);
      if (!spec) return { error: 'Could not save the specialty' };
    }
    return { ...rest, specializationId: spec.id };
  }
  return rest;
}
