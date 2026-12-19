import { config } from 'dotenv';
import { resolve } from 'path';
import readline from 'readline';
import { sql } from 'drizzle-orm';
import { closeDb, getDb, type Tx } from '../lib/db';
import { isHexId } from '../lib/db/ids';

// Load environment variables
config({ path: resolve(process.cwd(), '.env.local') });
config({ path: resolve(process.cwd(), '.env') });

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

// Answers are queued as lines arrive, so piped input (all lines at once) works like typing.
const lines: string[] = [];
const waiting: ((line: string) => void)[] = [];
let inputClosed = false;
rl.on('line', (line) => {
  const next = waiting.shift();
  if (next) next(line);
  else lines.push(line);
});
rl.on('close', () => {
  inputClosed = true;
  for (const next of waiting.splice(0)) next('');
});

function question(query: string): Promise<string> {
  process.stdout.write(query);
  if (lines.length) return Promise.resolve(lines.shift()!);
  if (inputClosed) return Promise.resolve('');
  return new Promise((resolve) => waiting.push(resolve));
}

function log(message: string, type: 'info' | 'success' | 'error' | 'warning' = 'info') {
  const icons = {
    info: 'ℹ️',
    success: '✅',
    error: '❌',
    warning: '⚠️',
  };
  console.log(`${icons[type]} ${message}`);
}

/**
 * Delete one clinic and everything it owns (Postgres).
 *
 * What goes is read from the database, not kept by hand:
 * - every row of a table with a `tenant_id` equal to the clinic's, except RETAINED tables;
 * - the clinic's patients that no other clinic shares (shared ones are detached: the clinic's
 *   `patient_tenants` link, guardians, attachments and notes go, and a password or login QR the
 *   clinic set up is cleared, since an unscoped one would open every clinic);
 * - reps linked to this clinic only whose login (if any) was this clinic's;
 * - then, following the foreign keys: a row that must point at something being deleted (NOT NULL,
 *   or ON DELETE CASCADE) goes too; a nullable pointer from a row that stays is cleared.
 * Everything happens in one transaction: either the whole clinic goes or nothing changes. Files on
 * Cloudinary are removed after the commit.
 *
 * Kept when a clinic is deleted:
 * - platform billing: sales invoices and the orders behind them, for BIR record retention;
 * - eMCR vouchers the clinic sold (batches and their codes): patients bought them, and an unused
 *   code must still activate.
 * Those rows must keep pointing at the clinic, so when there are any the `tenants` row is kept and
 * set inactive instead of deleted.
 */
const RETAINED = new Set(['platform_invoices', 'subscription_orders', 'voucher_batches', 'activation_codes']);

/** `tenant_id` here is an audience, not ownership (platform announcements to some clinics); its link rows cascade. */
const IGNORED = new Set(['platform_announcements', 'support_broadcasts']);

type Fk = { child: string; col: string; parent: string; action: string; nullable: boolean };

type Meta = {
  /** Tables with an `id` primary key. */
  withId: Set<string>;
  /** Tables with a `tenant_id` column. */
  withTenant: Set<string>;
  fks: Fk[];
};

type Plan = {
  /** Rows to delete, per table with an id. */
  doomed: Record<string, number>;
  /** Patients detached (they stay at other clinics). */
  detachedPatients: number;
  /** Reps detached (they keep their account or other clinics). */
  detachedReps: number;
  /** Retained rows pointing at the clinic: the tenants row is kept when this is above 0. */
  retained: Record<string, number>;
  /** Retained rows that would have to be deleted: the plan refuses these. */
  blockedBy: string[];
  /** Rows of OTHER clinics that go because they must point at something of this clinic's. */
  otherClinics: Record<string, number>;
};

const id = (name: string) => sql.identifier(name);

async function rows<T>(tx: Tx, query: ReturnType<typeof sql>): Promise<T[]> {
  return [...((await tx.execute(query)) as unknown as T[])];
}

async function loadMeta(tx: Tx): Promise<Meta> {
  const cols = await rows<{ tbl: string; col: string }>(
    tx,
    sql`select c.relname as tbl, a.attname as col
        from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped and a.attname in ('id', 'tenant_id')`
  );
  const fks = await rows<Fk>(
    tx,
    sql`select ch.relname as child, a.attname as col, pa.relname as parent, c.confdeltype as action, not a.attnotnull as nullable
        from pg_constraint c
        join pg_class ch on ch.oid = c.conrelid
        join pg_class pa on pa.oid = c.confrelid
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        join pg_attribute pk on pk.attrelid = c.confrelid and pk.attnum = c.confkey[1]
        where c.contype = 'f' and c.connamespace = 'public'::regnamespace and pk.attname = 'id'`
  );
  return {
    withId: new Set(cols.filter((c) => c.col === 'id').map((c) => c.tbl)),
    withTenant: new Set(cols.filter((c) => c.col === 'tenant_id').map((c) => c.tbl)),
    fks,
  };
}

/** NO ACTION / RESTRICT: the reference blocks a delete. CASCADE: the child goes with the parent. */
const blocks = (fk: Fk) => fk.action === 'a' || fk.action === 'r';
const followsParent = (fk: Fk) => (blocks(fk) && !fk.nullable) || fk.action === 'c';

/**
 * Work out every row that goes (temp table `doomed`), inside the transaction. Changes nothing
 * outside the temp table.
 */
async function planDeletion(tx: Tx, meta: Meta, tenantId: string): Promise<Plan> {
  await tx.execute(sql`create temp table doomed (tbl text not null, id text not null, primary key (tbl, id)) on commit drop`);

  // The clinic's own rows.
  for (const table of meta.withTenant) {
    if (!meta.withId.has(table) || RETAINED.has(table) || IGNORED.has(table)) continue;
    await tx.execute(sql`insert into doomed select ${table}, id from ${id(table)} where tenant_id = ${tenantId} on conflict do nothing`);
  }
  // Its patients that no other clinic shares.
  await tx.execute(sql`
    insert into doomed
    select 'patients', p.id from patients p
    where exists (select 1 from patient_tenants pt where pt.patient_id = p.id and pt.tenant_id = ${tenantId})
      and not exists (select 1 from patient_tenants pt where pt.patient_id = p.id and pt.tenant_id <> ${tenantId})
    on conflict do nothing`);
  // Reps linked to this clinic only, without a login of their own (rep-app reps keep their account).
  await tx.execute(sql`
    insert into doomed
    select 'medical_representatives', r.id from medical_representatives r
    where exists (select 1 from rep_tenants rt where rt.rep_id = r.id and rt.tenant_id = ${tenantId})
      and not exists (select 1 from rep_tenants rt where rt.rep_id = r.id and rt.tenant_id <> ${tenantId})
      and (r.user_id is null or exists (select 1 from users u where u.id = r.user_id and u.tenant_id = ${tenantId}))
    on conflict do nothing`);

  const retained: Record<string, number> = {};
  for (const table of RETAINED) {
    if (!meta.withTenant.has(table)) continue;
    const [{ n }] = await rows<{ n: number }>(tx, sql`select count(*)::int as n from ${id(table)} where tenant_id = ${tenantId}`);
    if (n) retained[table] = n;
  }
  if (!Object.keys(retained).length) await tx.execute(sql`insert into doomed values ('tenants', ${tenantId})`);

  // Follow the foreign keys until nothing more must go.
  const blockedBy = new Set<string>();
  for (let round = 0; round < 50; round++) {
    let added = 0;
    for (const fk of meta.fks) {
      if (!followsParent(fk) || !meta.withId.has(fk.child)) continue;
      const res = await rows<{ id: string }>(
        tx,
        sql`insert into doomed
            select ${fk.child}, c.id from ${id(fk.child)} c
            where c.${id(fk.col)} in (select d.id from doomed d where d.tbl = ${fk.parent})
            on conflict do nothing
            returning id`
      );
      if (res.length && RETAINED.has(fk.child)) blockedBy.add(`${fk.child}.${fk.col} → ${fk.parent}`);
      added += res.length;
    }
    if (!added) break;
  }

  const counts = await rows<{ tbl: string; n: number }>(tx, sql`select tbl, count(*)::int as n from doomed group by tbl order by tbl`);
  const [{ n: detachedPatients }] = await rows<{ n: number }>(
    tx,
    sql`select count(*)::int as n from patient_tenants pt
        where pt.tenant_id = ${tenantId} and not exists (select 1 from doomed d where d.tbl = 'patients' and d.id = pt.patient_id)`
  );
  const [{ n: detachedReps }] = await rows<{ n: number }>(
    tx,
    sql`select count(*)::int as n from rep_tenants rt
        where rt.tenant_id = ${tenantId} and not exists (select 1 from doomed d where d.tbl = 'medical_representatives' and d.id = rt.rep_id)`
  );
  const otherClinics: Record<string, number> = {};
  for (const table of meta.withTenant) {
    if (!meta.withId.has(table)) continue;
    const [{ n }] = await rows<{ n: number }>(
      tx,
      sql`select count(*)::int as n from ${id(table)} t
          where t.tenant_id <> ${tenantId} and exists (select 1 from doomed d where d.tbl = ${table} and d.id = t.id)`
    );
    if (n) otherClinics[table] = n;
  }
  return {
    otherClinics,
    doomed: Object.fromEntries(counts.map((c) => [c.tbl, c.n])),
    detachedPatients,
    detachedReps,
    retained,
    blockedBy: [...blockedBy],
  };
}

/** Rows deleted or cleared per table, for the summary. */
type Result = { deleted: Record<string, number>; cleared: Record<string, number>; tenantDeleted: boolean };

const bump = (map: Record<string, number>, key: string, n: number) => {
  if (n) map[key] = (map[key] ?? 0) + n;
};

/**
 * Runs work in a savepoint and reports a foreign-key failure instead of throwing.
 * A nested transaction is used on purpose: postgres.js remembers any failed query
 * inside a transaction and fails the commit, unless it ran in its own savepoint.
 */
async function savepoint<T>(tx: Tx, work: (sp: Tx) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: any }> {
  try {
    return { ok: true, value: await tx.transaction((sp) => work(sp as Tx)) };
  } catch (error: any) {
    if ((error?.code ?? error?.cause?.code) !== '23503') throw error;
    return { ok: false, error };
  }
}

async function executeDeletion(tx: Tx, meta: Meta, tenantId: string): Promise<Result> {
  const deleted: Record<string, number> = {};
  const cleared: Record<string, number> = {};
  const count = async (query: ReturnType<typeof sql>) => (await rows<unknown>(tx, query)).length;

  // Credentials this clinic set up on records that stay: an unscoped one would open every clinic.
  bump(cleared, 'patients.password', await count(sql`
    update patients set password = null, password_tenant_id = null
    where password_tenant_id = ${tenantId} returning id`));
  bump(cleared, 'patients.login_qr', await count(sql`
    update patients set login_qr_token_hash = null, login_qr_token_expiry = null, login_qr_tenant_id = null
    where login_qr_tenant_id = ${tenantId} returning id`));
  bump(cleared, 'emcr_accounts.password', await count(sql`
    update emcr_accounts set password = null, password_tenant_id = null
    where password_tenant_id = ${tenantId} returning id`));

  // Nullable pointers from rows that stay to rows that go.
  for (const fk of meta.fks) {
    if (!blocks(fk) || !fk.nullable) continue;
    const staying = meta.withId.has(fk.child)
      ? sql`and not exists (select 1 from doomed d where d.tbl = ${fk.child} and d.id = c.id)`
      : sql``;
    bump(
      cleared,
      `${fk.child}.${fk.col}`,
      await count(sql`
        update ${id(fk.child)} c set ${id(fk.col)} = null
        where c.${id(fk.col)} in (select d.id from doomed d where d.tbl = ${fk.parent}) ${staying}
        returning 1`)
    );
  }

  // Link tables (no id): the clinic's rows and rows pointing at anything that goes.
  const linkTables = [...new Set(meta.fks.map((f) => f.child))].filter((t) => !meta.withId.has(t));
  const deleteLinks = async () => {
    for (const table of linkTables) {
      const conds = meta.fks
        .filter((f) => f.child === table && blocks(f))
        .map((f) => sql`${id(f.col)} in (select d.id from doomed d where d.tbl = ${f.parent})`);
      if (meta.withTenant.has(table) && !IGNORED.has(table)) conds.push(sql`tenant_id = ${tenantId}`);
      if (!conds.length) continue;
      bump(deleted, table, await count(sql`delete from ${id(table)} where ${sql.join(conds, sql` or `)} returning 1`));
    }
  };
  await deleteLinks();

  // Tables with an id: delete in whatever order the foreign keys allow.
  let pending = Object.keys(
    Object.fromEntries((await rows<{ tbl: string }>(tx, sql`select distinct tbl from doomed`)).map((r) => [r.tbl, 1]))
  ).filter((t) => t !== 'tenants');
  let nulledCycles = false;
  while (pending.length) {
    const stuck: string[] = [];
    for (const table of pending) {
      const res = await savepoint(tx, async (sp) =>
        (await rows<unknown>(sp, sql`delete from ${id(table)} t where t.id in (select d.id from doomed d where d.tbl = ${table}) returning 1`)).length
      );
      if (res.ok) bump(deleted, table, res.value);
      else stuck.push(table);
    }
    if (stuck.length === pending.length) {
      if (nulledCycles) {
        throw new Error(`Could not delete ${stuck.join(', ')}: rows elsewhere still point at them.`);
      }
      // A cycle between rows that all go (e.g. a login and its profile): clear the nullable side.
      for (const fk of meta.fks) {
        if (!blocks(fk) || !fk.nullable || !stuck.includes(fk.child)) continue;
        await tx.execute(sql`
          update ${id(fk.child)} c set ${id(fk.col)} = null
          where c.${id(fk.col)} is not null and exists (select 1 from doomed d where d.tbl = ${fk.child} and d.id = c.id)`);
      }
      nulledCycles = true;
    }
    pending = stuck;
    await deleteLinks();
  }

  // The clinic itself, unless retained records still point at it.
  let tenantDeleted = false;
  const [{ n: keep }] = await rows<{ n: number }>(tx, sql`select count(*)::int as n from doomed where tbl = 'tenants'`);
  if (keep) {
    tenantDeleted = (await count(sql`delete from tenants where id = ${tenantId} returning 1`)) > 0;
  } else {
    await tx.execute(sql`update tenants set status = 'inactive', updated_at = now() where id = ${tenantId}`);
  }
  return { deleted, cleared, tenantDeleted };
}

/** Rows still pointing at the clinic, outside the retained tables. */
async function verifyTenantDeletion(tx: Tx, meta: Meta, tenantId: string): Promise<Record<string, number>> {
  const remaining: Record<string, number> = {};
  for (const table of meta.withTenant) {
    if (RETAINED.has(table) || IGNORED.has(table)) continue;
    const [{ n }] = await rows<{ n: number }>(tx, sql`select count(*)::int as n from ${id(table)} where tenant_id = ${tenantId}`);
    if (n) remaining[table] = n;
  }
  return remaining;
}

type StoredDoc = { url: string | null; metadata: any };

/**
 * Remove every file the clinic stored on Cloudinary: each document by its own record, then the
 * clinic's whole folder ({root}/{subdomain}/, lib/cloudinary.ts), then anything still carrying the
 * clinic's tag (e.g. stored under a folder of an earlier layout). Runs after the commit.
 */
async function deleteCloudinaryFiles(docs: StoredDoc[], tenantId: string, subdomain: string): Promise<{ deleted: number; failed: string[] }> {
  // lib/document-file is server-only; its cloudinaryRefForDocument is this same call.
  const { cloudinaryRefFromStored, deleteCloudinaryAssets, deleteFromCloudinary, isCloudinaryConfigured, tenantFolder, tenantTag } =
    await import('../lib/cloudinary');
  let deleted = 0;
  const failed: string[] = [];
  for (const doc of docs) {
    const ref = cloudinaryRefFromStored(doc.url ?? undefined, doc.metadata ?? undefined);
    if (!ref) continue;
    const result = await deleteFromCloudinary(ref.publicId, { resourceType: ref.resourceType, deliveryType: ref.deliveryType });
    if (result.success) deleted++;
    else failed.push(`${ref.publicId}: ${result.error ?? 'failed'}`);
  }

  if (!isCloudinaryConfigured()) return { deleted, failed };
  const sweeps = [
    // The clinic's folder: private files, and the public waiting-room ads.
    { match: { prefix: `${tenantFolder(subdomain)}/`, deliveryType: 'authenticated' }, resourceType: 'image' },
    { match: { prefix: `${tenantFolder(subdomain)}/`, deliveryType: 'authenticated' }, resourceType: 'raw' },
    { match: { prefix: `${tenantFolder(subdomain)}/`, deliveryType: 'upload' }, resourceType: 'image' },
    // Folders of the layout before {root}/{subdomain}/{type}, keyed by clinic id.
    { match: { prefix: `clinic-attachments/${tenantId}/`, deliveryType: 'authenticated' }, resourceType: 'image' },
    { match: { prefix: `clinic-attachments/${tenantId}/`, deliveryType: 'authenticated' }, resourceType: 'raw' },
    { match: { prefix: `clinic-documents/${tenantId}/`, deliveryType: 'authenticated' }, resourceType: 'image' },
    { match: { prefix: `clinic-documents/${tenantId}/`, deliveryType: 'authenticated' }, resourceType: 'raw' },
    { match: { prefix: `queue-display-ads/${tenantId}/`, deliveryType: 'upload' }, resourceType: 'image' },
    // Anything else tagged as the clinic's.
    { match: { tag: tenantTag(tenantId) }, resourceType: 'image' },
    { match: { tag: tenantTag(tenantId) }, resourceType: 'raw' },
  ] as const;
  for (const { match, resourceType } of sweeps) {
    const res = await deleteCloudinaryAssets(match, resourceType);
    deleted += res.deleted;
    const what = 'prefix' in match ? `${match.prefix} (${resourceType}/${match.deliveryType})` : `tag ${match.tag} (${resourceType})`;
    if (res.error) failed.push(`${what}: ${res.error}`);
  }
  return { deleted, failed };
}

function databaseLabel(): string {
  try {
    const url = new URL(process.env.DATABASE_URL ?? '');
    return `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
  } catch {
    return '(unparsable DATABASE_URL)';
  }
}

/** Thrown inside the transaction to roll it back when the operator says no. */
class Cancelled extends Error {}

async function main() {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('🗑️  Delete Tenant Script');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  try {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

    log('Connecting to database...', 'info');
    const db = getDb();
    log(`Database: ${databaseLabel()}`, 'warning');
    log(`Kept for record retention: ${[...RETAINED].join(', ')}`, 'info');

    // Get tenant identifier
    const identifier = (await question('Enter Tenant ID or Subdomain: ')).trim();
    if (!identifier) {
      log('Tenant identifier is required', 'error');
      rl.close();
      process.exit(1);
      return;
    }

    // Find tenant
    log('Finding tenant...', 'info');
    const ident = identifier.toLowerCase();
    const [tenant] = await rows<{ id: string; name: string; subdomain: string; status: string; created_at: Date }>(
      db as unknown as Tx,
      isHexId(identifier)
        ? sql`select id, name, subdomain, status, created_at from tenants where id = ${ident} or subdomain = ${ident} limit 1`
        : sql`select id, name, subdomain, status, created_at from tenants where subdomain = ${ident} limit 1`
    );

    if (!tenant) {
      log(`Tenant not found: ${identifier}`, 'error');
      log('Please check the tenant ID or subdomain and try again.', 'info');
      rl.close();
      await closeDb();
      process.exit(1);
      return;
    }

    // Display tenant information
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('Tenant Information:');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`  ID: ${tenant.id}`);
    console.log(`  Name: ${tenant.name}`);
    console.log(`  Subdomain: ${tenant.subdomain}`);
    console.log(`  Status: ${tenant.status}`);
    console.log(`  Created: ${tenant.created_at}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    let files: StoredDoc[] = [];
    let result: Result | null = null;
    let plan: Plan | null = null;
    try {
      await db.transaction(async (tx) => {
        const meta = await loadMeta(tx);

        // Get statistics
        log('Analyzing tenant data...', 'info');
        plan = await planDeletion(tx, meta, tenant.id);
        if (plan.blockedBy.length) {
          throw new Error(`Retained records would have to be deleted (${plan.blockedBy.join('; ')}). Nothing was changed.`);
        }

        const tables = Object.entries(plan.doomed);
        if (!tables.length && !plan.detachedPatients && !plan.detachedReps) {
          log('No data found for this tenant', 'info');
        } else {
          console.log('Data Summary:');
          for (const [table, n] of tables) console.log(`  ${table.padEnd(36)} ${n.toLocaleString()} to delete`);
          if (plan.detachedPatients) console.log(`  ${'patients (shared)'.padEnd(36)} ${plan.detachedPatients.toLocaleString()} to detach`);
          if (plan.detachedReps) console.log(`  ${'medical_representatives (shared)'.padEnd(36)} ${plan.detachedReps.toLocaleString()} to detach`);
          console.log('');
        }
        if (Object.keys(plan.otherClinics).length) {
          log(
            `Rows of OTHER clinics go too, because they must point at this clinic's records: ` +
              Object.entries(plan.otherClinics).map(([t, n]) => `${t}: ${n}`).join(', '),
            'warning'
          );
        }
        if (Object.keys(plan.retained).length) {
          log(
            `Retained records point at this clinic (${Object.entries(plan.retained).map(([t, n]) => `${t}: ${n}`).join(', ')}): ` +
              'the tenant record is kept and set inactive instead of deleted.',
            'warning'
          );
        }

        // Confirmation
        log('⚠️  WARNING: This will permanently delete the tenant and ALL associated data!', 'warning');
        log('This action CANNOT be undone!', 'warning');
        const confirm1 = await question(`\nType the subdomain "${tenant.subdomain}" to confirm: `);
        if (confirm1.trim() !== tenant.subdomain) throw new Cancelled();
        const confirm2 = await question('Are you absolutely sure? (yes/no): ');
        if (confirm2.toLowerCase() !== 'yes') throw new Cancelled();

        files = await rows<StoredDoc>(tx, sql`select url, metadata from documents where tenant_id = ${tenant.id}`);

        // Delete tenant data
        log('\nStarting deletion process...', 'info');
        result = await executeDeletion(tx, meta, tenant.id);

        // Verify deletion
        log('\nVerifying all tenant references have been removed...', 'info');
        const remaining = await verifyTenantDeletion(tx, meta, tenant.id);
        if (Object.keys(remaining).length > 0) {
          log('Warning: Some rows still reference this tenant:', 'warning');
          for (const [table, n] of Object.entries(remaining)) log(`  ${table}: ${n} rows still exist`, 'warning');
          const proceed = await question('\nCommit the deletion anyway? (yes/no): ');
          if (proceed.toLowerCase() !== 'yes') throw new Cancelled();
        } else {
          log('✓ All tenant references verified as deleted', 'success');
        }
      });
    } catch (error) {
      if (error instanceof Cancelled) {
        log('Deletion cancelled (nothing was changed)', 'info');
        rl.close();
        await closeDb();
        process.exit(0);
        return;
      }
      throw error;
    }
    const done = result as Result | null;
    if (!done) throw new Error('Deletion did not run');

    // A local database (a dev copy, a scratch test) still holds the real clinics' subdomains and
    // ids, and .env.local may carry the real Cloudinary keys: removing "its" files there would
    // delete production uploads. Local runs keep the files unless --with-files says otherwise.
    const { isLocalPgUrl } = await import('./dev-db/guard');
    if (isLocalPgUrl(process.env.DATABASE_URL ?? '') && !process.argv.includes('--with-files')) {
      log('Local database: Cloudinary files left in place (pass --with-files to remove them).', 'warning');
    } else {
      log('Removing uploaded files from Cloudinary...', 'info');
      const removed = await deleteCloudinaryFiles(files, tenant.id, tenant.subdomain);
      log(`  ✓ Deleted ${removed.deleted} Cloudinary files`, 'success');
      for (const f of removed.failed) log(`  ✗ Not deleted from Cloudinary: ${f}`, 'error');
    }

    const totalDeleted = Object.values(done.deleted).reduce((sum, n) => sum + n, 0);
    const totalCleared = Object.values(done.cleared).reduce((sum, n) => sum + n, 0);
    const p = plan as Plan | null;

    // Summary
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('✅ Deletion Complete!');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    console.log('Deletion Summary:');
    for (const [table, n] of Object.entries(done.deleted).sort()) {
      console.log(`  ${table.padEnd(36)} ${n.toLocaleString().padStart(10)} rows`);
    }
    if (totalCleared) {
      console.log('\nCleared references (rows kept):');
      for (const [column, n] of Object.entries(done.cleared).sort()) console.log(`  ${column.padEnd(36)} ${n.toLocaleString().padStart(10)}`);
    }

    console.log(`\n  ${'Total Rows Deleted'.padEnd(36)} ${totalDeleted.toLocaleString().padStart(10)}`);
    console.log(`  ${'Shared Patients Detached'.padEnd(36)} ${(p?.detachedPatients ?? 0).toLocaleString().padStart(10)}`);
    console.log(`  ${'Shared Reps Detached'.padEnd(36)} ${(p?.detachedReps ?? 0).toLocaleString().padStart(10)}`);
    console.log(`  ${'Tenant Deleted'.padEnd(36)} ${done.tenantDeleted ? 'Yes' : 'No (kept inactive for retained records)'}`);
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    log('Tenant deletion completed successfully', 'success');

    rl.close();
    await closeDb();
    process.exit(0);
  } catch (error: any) {
    log(`Error: ${error.message}`, 'error');
    console.error(error);
    rl.close();
    await closeDb().catch(() => {});
    process.exit(1);
  }
}

// Run the script
main().catch((error) => {
  console.error('\n❌ Script failed:', error);
  rl.close();
  process.exit(1);
});
