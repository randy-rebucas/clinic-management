import 'server-only';

import { and, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { getDb, type DbOrTx } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import { backupRecords, users } from '@/lib/db/schema';

/**
 * In-app backups (`backup_records`, replaces models/BackupRecord) and the snapshot of one
 * clinic's rows that goes into one.
 *
 * What a snapshot holds, table by table:
 * - every table with a `tenant_id`, filtered to the clinic, except SKIPPED_TENANT_TABLES;
 * - the clinic's own `tenants` row;
 * - child tables without a `tenant_id`, through their parent (CHILD_TABLES);
 * - the clinic's patients (through `patient_tenants`) and their pre-existing conditions;
 * - the reps linked to the clinic (through `rep_tenants`), public profile fields only.
 * Tables in NOT_BACKED_UP are platform-level, another party's account, or credentials. Every
 * table must be in one of these lists; an integration test fails when a new one is not.
 * Credential columns (CREDENTIAL_COLUMN) are removed from every row.
 */

/** Tenant tables left out: credentials, device tokens, platform billing state, SMS logs, backups. */
export const SKIPPED_TENANT_TABLES = [
  'backup_records',
  'mobile_devices',
  'push_subscriptions',
  'subscription_orders',
  'counters',
  'otp_challenges',
  'sms_messages',
  'sms_usage',
] as const;

/** Child table → [foreign-key column, parent table with a tenant_id]. */
export const CHILD_TABLES: Record<string, [string, string]> = {
  clinic_sponsorship_payments: ['sponsorship_id', 'clinic_sponsorships'],
  conversation_members: ['conversation_id', 'conversations'],
  doctor_internal_notes: ['doctor_id', 'doctors'],
  emcr_invite_dependents: ['invite_id', 'emcr_invites'],
  hmo_claim_batch_claims: ['batch_id', 'hmo_claim_batches'],
  hmo_claim_batch_remittances: ['batch_id', 'hmo_claim_batches'],
  invoice_discounts: ['invoice_id', 'invoices'],
  invoice_items: ['invoice_id', 'invoices'],
  invoice_pay_links: ['invoice_id', 'invoices'],
  invoice_payment_claims: ['invoice_id', 'invoices'],
  invoice_payments: ['invoice_id', 'invoices'],
  medical_representative_visit_products: ['visit_id', 'medical_representative_visits'],
  membership_referrals: ['membership_id', 'memberships'],
  membership_transactions: ['membership_id', 'memberships'],
  message_hidden_for: ['message_id', 'messages'],
  notification_preferences: ['user_id', 'users'],
  prescription_dispenses: ['prescription_id', 'prescriptions'],
  prescription_medications: ['prescription_id', 'prescriptions'],
  rep_delivery_lines: ['delivery_id', 'rep_deliveries'],
  role_permissions: ['role_id', 'roles'],
  settings_display_ad_files: ['settings_id', 'settings'],
  support_request_replies: ['support_request_id', 'support_requests'],
  user_permissions: ['user_id', 'users'],
  visit_diagnoses: ['visit_id', 'visits'],
  visit_imaging: ['visit_id', 'visits'],
  visit_lab_results: ['visit_id', 'visits'],
  visit_prescriptions: ['visit_id', 'visits'],
  visit_procedures: ['visit_id', 'visits'],
  visit_treatment_medications: ['visit_id', 'visits'],
};

/** Tables reached through link tables rather than a tenant_id. */
export const SHARED_TABLES = ['tenants', 'patients', 'patient_pre_existing_conditions', 'medical_representatives'] as const;

/** Never in a clinic's backup. */
export const NOT_BACKED_UP = [
  'emcr_accounts', // the patient's own app account
  'idempotency_keys',
  'medical_representative_payments', // the rep's own billing
  'platform_announcements',
  'platform_nonces',
  'platform_settings',
  'refresh_tokens',
  'rep_ai_usages',
  'rep_app_signups',
  'rep_referral_codes',
  'rep_team_managers',
  'rep_team_payments',
  'rep_teams',
  'specializations', // a platform-wide list
  'support_broadcasts',
  'voucher_purchases', // a patient's own online purchase, paid to the platform
] as const;

/** A rep's profile as a clinic may keep it: no account, billing, team or other clinics' notes. */
const REP_PUBLIC_COLUMNS = ['id', 'first_name', 'last_name', 'email', 'phone', 'company', 'territory', 'title', 'bio', 'status', 'profile_image', 'created_at', 'updated_at'];

/**
 * Passwords, sign-in codes, tokens and encrypted keys. Replaces SECRET_FIELDS for Postgres:
 * by column name, in every table. content_hash (document seals) is a checksum, not a secret.
 */
export const CREDENTIAL_COLUMN =
  /^(password|temp_password|temp_password_expires_at|password_tenant_id|otp|otp_attempts|otp_expiry|totp_secret|totp_pending_secret|totp_last_used_step|login_qr_token_expiry|activation_token_expires_at|feedback_token|webhook_token|push_token|third_party_api_key|code_encrypted|secrets)$|_hash$|_enc$/;
const KEPT_DESPITE_NAME = new Set(['content_hash']);
export const isCredentialColumn = (column: string) => CREDENTIAL_COLUMN.test(column) && !KEPT_DESPITE_NAME.has(column);

export class BackupTooLargeError extends Error {}

type Snapshot = { data: Record<string, unknown[]>; counts: Record<string, number>; totalDocuments: number; sizeBytes: number };

/**
 * Read the clinic's rows, as JSON (ids are hex strings, times ISO strings), in one read-only
 * repeatable-read transaction so the tables agree with each other. Throws BackupTooLargeError
 * past maxBytes.
 */
export async function snapshotClinic(tenantId: string, maxBytes: number): Promise<Snapshot> {
  return getDb().transaction(
    async (tx) => {
      const columns = (await tx.execute(sql`
        select table_name, column_name from information_schema.columns c
        where table_schema = 'public'
          and exists (select 1 from information_schema.tables t where t.table_schema = 'public' and t.table_name = c.table_name and t.table_type = 'BASE TABLE')
        order by table_name, ordinal_position`)) as unknown as Array<{ table_name: string; column_name: string }>;
      const byTable = new Map<string, string[]>();
      for (const c of columns) byTable.set(c.table_name, [...(byTable.get(c.table_name) ?? []), c.column_name]);

      const skipped = new Set<string>(SKIPPED_TENANT_TABLES);
      const patientIds = sql`(select patient_id from patient_tenants where tenant_id = ${tenantId})`;
      const plan: Array<[string, ReturnType<typeof sql>]> = [['tenants', sql`t.id = ${tenantId}`]];
      for (const [table, cols] of byTable) {
        if (cols.includes('tenant_id') && !skipped.has(table) && table !== 'tenants') plan.push([table, sql`t.tenant_id = ${tenantId}`]);
      }
      for (const [table, [fk, parent]] of Object.entries(CHILD_TABLES)) {
        if (!byTable.has(table)) continue;
        plan.push([table, sql`t.${sql.identifier(fk)} in (select id from ${sql.identifier(parent)} where tenant_id = ${tenantId})`]);
      }
      plan.push(['patients', sql`t.id in ${patientIds}`]);
      plan.push(['patient_pre_existing_conditions', sql`t.patient_id in ${patientIds}`]);
      plan.push(['medical_representatives', sql`t.id in (select rep_id from rep_tenants where tenant_id = ${tenantId})`]);

      const data: Record<string, unknown[]> = {};
      let sizeBytes = 0;
      for (const [table, where] of plan) {
        const cols = byTable.get(table) ?? [];
        const drop = table === 'medical_representatives' ? cols.filter((c) => !REP_PUBLIC_COLUMNS.includes(c)) : cols.filter(isCredentialColumn);
        const order = cols.includes('id') ? sql` order by t.id` : sql``;
        // to_jsonb minus the dropped keys (json_build_object stops at 50 columns). A JS array in
        // a sql`` fragment becomes a tuple, so the names go in as a JSON array.
        const rows = (await tx.execute(
          sql`select to_jsonb(t) - array(select jsonb_array_elements_text(${JSON.stringify(drop)}::jsonb)) as r
              from ${sql.identifier(table)} t where ${where}${order}`
        )) as unknown as Array<{ r: Record<string, unknown> }>;
        if (!rows.length) continue;
        const out: unknown[] = [];
        for (const { r } of rows) {
          sizeBytes += Buffer.byteLength(JSON.stringify(r), 'utf8');
          if (sizeBytes > maxBytes) throw new BackupTooLargeError();
          out.push(r);
        }
        data[table] = out;
      }
      const counts = Object.fromEntries(Object.entries(data).map(([t, rows]) => [t, rows.length]));
      const totalDocuments = Object.values(counts).reduce((s, n) => s + n, 0);
      return { data, counts, totalDocuments, sizeBytes };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

// ---------------------------------------------------------------------------------------------
// backup_records
// ---------------------------------------------------------------------------------------------

export async function countBackups(tenantId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db.select({ n: count() }).from(backupRecords).where(eq(backupRecords.tenantId, tenantId));
  return row?.n ?? 0;
}

const listColumns = {
  id: backupRecords.id,
  label: backupRecords.label,
  status: backupRecords.status,
  createdAt: backupRecords.createdAt,
  createdBy: backupRecords.createdBy,
  createdByEmail: backupRecords.createdByEmail,
  collections: backupRecords.collections,
  counts: backupRecords.counts,
  totalDocuments: backupRecords.totalDocuments,
  sizeBytes: backupRecords.sizeBytes,
  errorMessage: backupRecords.errorMessage,
};

/**
 * A page of the clinic's backups (without contents), newest first, with who made each (the
 * clinic's own users only), the total, the bytes stored and the newest completed one.
 */
export async function listBackups(tenantId: string, page: number, limit: number, db: DbOrTx = getDb()) {
  const where = eq(backupRecords.tenantId, tenantId);
  const [rows, [totals], [last]] = await Promise.all([
    db.select(listColumns).from(backupRecords).where(where).orderBy(desc(backupRecords.createdAt)).offset((page - 1) * limit).limit(limit),
    db.select({ n: count(), bytes: sql<number>`coalesce(sum(${backupRecords.sizeBytes}), 0)::int` }).from(backupRecords).where(where),
    db
      .select({ createdAt: backupRecords.createdAt, sizeBytes: backupRecords.sizeBytes })
      .from(backupRecords)
      .where(and(where, eq(backupRecords.status, 'completed')))
      .orderBy(desc(backupRecords.createdAt))
      .limit(1),
  ]);
  const ids = [...new Set(rows.map((r) => r.createdBy))];
  const people = ids.length
    ? await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(and(inArray(users.id, ids), eq(users.tenantId, tenantId)))
    : [];
  return {
    rows,
    people: new Map(people.map((p) => [p.id, p])),
    total: totals?.n ?? 0,
    storedBytes: totals?.bytes ?? 0,
    last: last ?? null,
  };
}

export async function createBackupRecord(
  input: {
    tenantId: string;
    createdBy: string;
    createdByEmail?: string;
    label?: string;
    collections: string[];
    counts: Record<string, number>;
    totalDocuments: number;
    sizeBytes: number;
    version: string;
    data: Record<string, unknown[]>;
  },
  db: DbOrTx = getDb()
): Promise<string> {
  const [row] = await db
    .insert(backupRecords)
    .values({ id: newId(), status: 'completed', ...input, createdByEmail: input.createdByEmail ?? null, label: input.label ?? null })
    .returning({ id: backupRecords.id });
  return row.id;
}

export async function deleteBackup(id: string, tenantId: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .delete(backupRecords)
    .where(and(eq(backupRecords.id, id), eq(backupRecords.tenantId, tenantId)))
    .returning({ id: backupRecords.id, label: backupRecords.label, sizeBytes: backupRecords.sizeBytes, createdAt: backupRecords.createdAt });
  return row ?? null;
}

export async function getBackup(id: string, tenantId: string, db: DbOrTx = getDb()) {
  const [row] = await db
    .select({
      id: backupRecords.id,
      label: backupRecords.label,
      createdAt: backupRecords.createdAt,
      version: backupRecords.version,
      collections: backupRecords.collections,
      counts: backupRecords.counts,
      totalDocuments: backupRecords.totalDocuments,
      data: backupRecords.data,
    })
    .from(backupRecords)
    .where(and(eq(backupRecords.id, id), eq(backupRecords.tenantId, tenantId)))
    .limit(1);
  return row ?? null;
}
