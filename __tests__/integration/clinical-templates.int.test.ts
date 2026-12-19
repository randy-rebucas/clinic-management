import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { roles, tenants, users } from '@/lib/db/schema';
import {
  countOwnTemplates,
  createTemplate,
  deleteEditableTemplate,
  DuplicateShortcutError,
  getEditableTemplate,
  listTemplates,
  noteTemplateUse,
  updateTemplate,
} from '@/lib/data/clinical-templates';
import { resetDb } from './db';

const db = () => getDb();

async function tenant(subdomain: string) {
  const id = newId();
  await db().insert(tenants).values({ id, name: subdomain, subdomain });
  return id;
}

async function user(tenantId: string, name: string) {
  let [role] = await db().select().from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, 'doctor')));
  if (!role) [role] = await db().insert(roles).values({ id: newId(), name: 'doctor', displayName: 'Doctor', tenantId }).returning();
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId: role.id, name, email: `${id}@x.dev`, password: 'x' });
  return id;
}

const phrase = (name: string, shortcut: string, shared = false) => ({ kind: 'phrase' as const, name, shortcut, text: `${name} text`, shared });

beforeEach(resetDb);
afterAll(closeDb);

describe('clinical templates', () => {
  it('lists own and shared templates, most used first, with the owner’s name', async () => {
    const t = await tenant('alpha');
    const ana = await user(t, 'Dr. Ana');
    const ben = await user(t, 'Dr. Ben');
    const mine = await createTemplate(t, ana, phrase('Mine', 'mine'));
    const shared = await createTemplate(t, ben, phrase('Shared', 'sh', true));
    await createTemplate(t, ben, phrase('Private', 'pv'));
    const rx = await createTemplate(t, ana, { kind: 'prescription', name: 'Amox', medications: [{ name: 'Amoxicillin' }] });
    await noteTemplateUse(t, shared._id, ana);
    await noteTemplateUse(t, shared._id, ana);
    await noteTemplateUse(t, rx._id, ana);

    const all = await listTemplates(t, ana, undefined);
    expect(all.map((x) => x.name)).toEqual(['Shared', 'Amox', 'Mine']);
    expect(all[0]).toMatchObject({ _id: shared._id, ownerId: { _id: ben, name: 'Dr. Ben' }, usageCount: 2, lastUsedAt: expect.any(Date), shared: true });
    expect((await listTemplates(t, ana, 'phrase')).map((x) => x._id)).toEqual([shared._id, mine._id]);
    expect(await countOwnTemplates(t, ana)).toBe(2);
    expect(await listTemplates(await tenant('beta'), ana, undefined)).toEqual([]);
  });

  it('a shortcut is unique among one person’s phrases', async () => {
    const t = await tenant('alpha');
    const ana = await user(t, 'Dr. Ana');
    const ben = await user(t, 'Dr. Ben');
    await createTemplate(t, ana, phrase('One', 'bp'));
    await expect(createTemplate(t, ana, phrase('Two', 'bp'))).rejects.toBeInstanceOf(DuplicateShortcutError);
    await createTemplate(t, ben, phrase('Ben’s', 'bp'));
    const other = await createTemplate(t, ana, phrase('Other', 'hr'));
    await expect(updateTemplate(t, other._id, { shortcut: 'bp' })).rejects.toBeInstanceOf(DuplicateShortcutError);
  });

  it('owners edit their own; admins also edit and delete shared ones', async () => {
    const t = await tenant('alpha');
    const ana = await user(t, 'Dr. Ana');
    const ben = await user(t, 'Dr. Ben');
    const shared = await createTemplate(t, ben, phrase('Shared', 'sh', true));
    const priv = await createTemplate(t, ben, phrase('Private', 'pv'));

    expect(await getEditableTemplate(t, shared._id, ana, false)).toBeNull();
    expect(await getEditableTemplate(t, shared._id, ana, true)).toMatchObject({ ownerId: { _id: ben, name: 'Dr. Ben' } });
    expect(await getEditableTemplate(t, priv._id, ana, true)).toBeNull();
    await updateTemplate(t, shared._id, { name: 'Renamed', specialty: null });
    expect((await getEditableTemplate(t, shared._id, ben, false))?.name).toBe('Renamed');

    expect(await deleteEditableTemplate(t, priv._id, ana, true)).toBeNull();
    expect(await deleteEditableTemplate(t, shared._id, ana, true)).toMatchObject({ name: 'Renamed' });
    expect(await listTemplates(t, ben, undefined)).toHaveLength(1);
  });
});
