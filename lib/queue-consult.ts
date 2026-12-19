import 'server-only';
import { countActiveDoctors } from '@/lib/data/doctors';
import { entriesInConsult } from '@/lib/data/queue';
import { consultBlocker } from '@/lib/queue-order';

/** Checks `entry` against the clinic's live consults; see consultBlocker for the rule. */
export async function findConsultBlocker(tenantId: string, entry: { _id: unknown; doctor?: unknown }) {
  const [inConsult, doctorCount] = await Promise.all([entriesInConsult(String(tenantId)), countActiveDoctors(String(tenantId))]);
  return consultBlocker(entry, inConsult, doctorCount);
}
