import 'server-only';
import { sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { getDb, type DbOrTx } from '@/lib/db';
import {
  idempotencyKeys,
  otpChallenges,
  patientMessages,
  platformNonces,
  refreshTokens,
  repAppSignups,
  subscriptionOrders,
  webhookDeliveries,
} from '@/lib/db/schema';

/**
 * Deletes the rows Mongo's TTL indexes used to remove on their own (the `// TTL:` comments in
 * lib/db/schema). Reads already ignore these rows; this only keeps the tables from growing.
 * notifications and sms_messages are cleaned by their own helpers in the same cron.
 */

const BATCH = 5000;

type Rule = { name: string; table: PgTable & { id: unknown }; where: SQL };

function rules(now: Date): Rule[] {
  const at = (ms: number) => sql`${new Date(now.getTime() - ms).toISOString()}::timestamptz`;
  const nowSql = at(0);
  const DAY = 24 * 60 * 60 * 1000;
  return [
    { name: 'refreshTokens', table: refreshTokens, where: sql`${refreshTokens.expiresAt} < ${nowSql}` },
    { name: 'otpChallenges', table: otpChallenges, where: sql`${otpChallenges.expiresAt} < ${nowSql}` },
    { name: 'platformNonces', table: platformNonces, where: sql`${platformNonces.expiresAt} < ${nowSql}` },
    { name: 'idempotencyKeys', table: idempotencyKeys, where: sql`${idempotencyKeys.expiresAt} < ${nowSql}` },
    { name: 'repAppSignups', table: repAppSignups, where: sql`${repAppSignups.expiresAt} < ${nowSql}` },
    {
      name: 'subscriptionOrders',
      table: subscriptionOrders,
      where: sql`${subscriptionOrders.status} = 'pending' and ${subscriptionOrders.createdAt} < ${at(2 * 60 * 60 * 1000)}`,
    },
    { name: 'webhookDeliveries', table: webhookDeliveries, where: sql`${webhookDeliveries.createdAt} < ${at(30 * DAY)}` },
    { name: 'patientMessages', table: patientMessages, where: sql`${patientMessages.createdAt} < ${at(365 * DAY)}` },
  ];
}

/** Delete in batches so no single statement runs long or holds many locks. */
async function deleteInBatches(rule: Rule, db: DbOrTx): Promise<number> {
  let total = 0;
  for (;;) {
    const res = await db.execute(
      sql`delete from ${rule.table} where id in (select id from ${rule.table} where ${rule.where} limit ${BATCH})`
    );
    const n = Number((res as unknown as { count?: number }).count ?? 0);
    total += n;
    if (n < BATCH) return total;
  }
}

/** Remove every expired row; returns how many each table lost. */
export async function deleteExpiredRows(now: Date = new Date(), db: DbOrTx = getDb()): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const rule of rules(now)) out[rule.name] = await deleteInBatches(rule, db);
  return out;
}
