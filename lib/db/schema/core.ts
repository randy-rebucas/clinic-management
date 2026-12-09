import { integer, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { idPk, idRef } from '../ids';

/** createdAt / updatedAt, matching Mongoose `{ timestamps: true }`. */
export const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

/**
 * Per-tenant sequence counters (models/Counter.ts). tenant_id is null for global sequences;
 * NULLS NOT DISTINCT keeps (null, key) unique too, as the Mongo unique index did.
 * The FK to tenants is added once the tenancy schema exists.
 */
export const counters = pgTable(
  'counters',
  {
    id: idPk(),
    tenantId: idRef('tenant_id'),
    key: text('key').notNull(),
    seq: integer('seq').notNull().default(0),
    ...timestamps,
  },
  (t) => [unique('counters_tenant_key_uq').on(t.tenantId, t.key).nullsNotDistinct()]
);
