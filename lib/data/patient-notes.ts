import 'server-only';

import { and, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId } from '@/lib/db/ids';
import { patientNotes } from '@/lib/db/schema';

/**
 * Staff notes on a patient (Postgres, `patient_notes`). The API keeps the Mongo shape:
 * `_id`, `patient`, `author: { userId, name, role }`, absent fields left out.
 */

export type NoteVisibility = 'private' | 'internal' | 'shared';
export type NotePriority = 'low' | 'normal' | 'high';
type NoteRow = typeof patientNotes.$inferSelect;

export type PatientNoteDoc = {
  _id: string;
  patient: string;
  author: { userId: string; name: string; role: string };
  content: string;
  visibility: NoteVisibility;
  priority?: NotePriority;
  tags: string[];
  attachments?: unknown[];
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
};

export function noteDoc(row: NoteRow): PatientNoteDoc {
  const doc: PatientNoteDoc = {
    _id: row.id,
    patient: row.patientId,
    author: { userId: row.authorUserId, name: row.authorName, role: row.authorRole },
    content: row.content,
    visibility: row.visibility,
    tags: row.tags,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.priority != null) doc.priority = row.priority;
  if (row.attachments != null) doc.attachments = row.attachments;
  if (row.tenantId != null) doc.tenantId = row.tenantId;
  return doc;
}

/**
 * The clinic's notes on a patient that the reader may see, newest first: shared and internal
 * notes, and the reader's own private ones. `visibility` narrows to one kind (private = own only).
 */
export async function listPatientNotes(
  input: { tenantId: string; patientId: string; readerId: string; visibility?: string | null; limit: number; skip: number },
  db: DbOrTx = getDb()
): Promise<{ notes: PatientNoteDoc[]; total: number }> {
  const ownPrivate = and(eq(patientNotes.visibility, 'private'), eq(patientNotes.authorUserId, input.readerId));
  let visible: SQL | undefined;
  if (input.visibility === 'private') visible = ownPrivate;
  else if (input.visibility === 'internal' || input.visibility === 'shared') visible = eq(patientNotes.visibility, input.visibility);
  else visible = or(inArray(patientNotes.visibility, ['internal', 'shared']), ownPrivate);

  const where = and(eq(patientNotes.tenantId, input.tenantId), eq(patientNotes.patientId, input.patientId), visible);
  const rows = await db
    .select({ note: patientNotes, total: sql<number>`count(*) over()`.mapWith(Number) })
    .from(patientNotes)
    .where(where)
    .orderBy(desc(patientNotes.createdAt), desc(patientNotes.id))
    .limit(input.limit)
    .offset(input.skip);
  let total = rows[0]?.total ?? 0;
  if (!rows.length && input.skip > 0) {
    const [row] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(patientNotes).where(where);
    total = row?.n ?? 0;
  }
  return { notes: rows.map((r) => noteDoc(r.note)), total };
}

export async function createPatientNote(
  input: {
    tenantId: string;
    patientId: string;
    author: { userId: string; name: string; role: string };
    content: string;
    visibility: NoteVisibility;
    priority: NotePriority;
    tags: string[];
  },
  db: DbOrTx = getDb()
): Promise<PatientNoteDoc> {
  const [row] = await db
    .insert(patientNotes)
    .values({
      tenantId: input.tenantId,
      patientId: input.patientId,
      authorUserId: input.author.userId,
      authorName: input.author.name,
      authorRole: input.author.role,
      content: input.content,
      visibility: input.visibility,
      priority: input.priority,
      tags: input.tags,
    })
    .returning();
  return noteDoc(row);
}

/** One of the clinic's notes on the patient. */
export async function getPatientNote(tenantId: string, patientId: string, noteId: string, db: DbOrTx = getDb()): Promise<PatientNoteDoc | null> {
  if (!isHexId(noteId) || !isHexId(patientId)) return null;
  const [row] = await db
    .select()
    .from(patientNotes)
    .where(and(eq(patientNotes.id, noteId.toLowerCase()), eq(patientNotes.patientId, patientId.toLowerCase()), eq(patientNotes.tenantId, tenantId)));
  return row ? noteDoc(row) : null;
}

export async function updatePatientNote(
  noteId: string,
  changes: Partial<{ content: string; visibility: NoteVisibility; priority: NotePriority; tags: string[] }>,
  db: DbOrTx = getDb()
): Promise<PatientNoteDoc | null> {
  const [row] = await db
    .update(patientNotes)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(patientNotes.id, noteId))
    .returning();
  return row ? noteDoc(row) : null;
}

export async function deletePatientNote(noteId: string, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db.delete(patientNotes).where(eq(patientNotes.id, noteId)).returning({ id: patientNotes.id });
  return rows.length > 0;
}
