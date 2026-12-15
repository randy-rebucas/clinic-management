import 'server-only';

import { eq } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { isHexId, newId } from '@/lib/db/ids';
import { surveys, users, visits } from '@/lib/db/schema';

/**
 * Post-visit feedback (`surveys`, one response per visit) and the visit a feedback link names.
 * Replaces models/Survey.
 */

const hex = (id: unknown): string | null => (isHexId(String(id ?? '')) ? String(id).toLowerCase() : null);

/** The visit behind a feedback link, with its provider's name. */
export async function visitByFeedbackToken(token: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({
      _id: visits.id,
      tenantId: visits.tenantId,
      patient: visits.patientId,
      date: visits.date,
      visitType: visits.visitType,
      status: visits.status,
      providerName: users.name,
    })
    .from(visits)
    .leftJoin(users, eq(users.id, visits.providerId))
    .where(eq(visits.feedbackToken, token))
    .limit(1);
  if (!row) return null;
  const { providerName, ...visit } = row;
  return { ...visit, provider: providerName !== null ? { name: providerName } : null };
}

/** Whether feedback was already given for this visit. */
export async function surveyExists(visitId: unknown, db: DbOrTx = getDb()): Promise<boolean> {
  const id = hex(visitId);
  if (!id) return false;
  const [row] = await db.select({ id: surveys.id }).from(surveys).where(eq(surveys.visitId, id)).limit(1);
  return !!row;
}

export type NewSurvey = Omit<typeof surveys.$inferInsert, 'id' | 'createdAt' | 'updatedAt'>;

/** Save a visit's response; false when the visit already has one (the unique index decides). */
export async function insertSurvey(values: NewSurvey, db: DbOrTx = getDb()): Promise<boolean> {
  const rows = await db
    .insert(surveys)
    .values({ ...values, id: newId() })
    .onConflictDoNothing({ target: surveys.visitId })
    .returning({ id: surveys.id });
  return rows.length > 0;
}
