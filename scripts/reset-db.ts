import { config } from 'dotenv';
import { resolve } from 'path';
import readline from 'readline';
import { sql } from 'drizzle-orm';
import { closeDb, getDb } from '../lib/db';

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

// Table groups for selective cleaning
const TABLE_GROUPS = {
  audit: { name: 'Audit & Notifications', tables: ['audit_logs', 'notifications'] },
  clinical: {
    name: 'Clinical Records',
    tables: ['visits', 'appointments', 'prescriptions', 'lab_results', 'imaging', 'procedures', 'referrals'],
  },
  billing: { name: 'Billing & Financial', tables: ['invoices', 'memberships'] },
  patients: { name: 'Patients', tables: ['patients'] },
  users: {
    name: 'Users & Staff',
    tables: [
      'admins',
      'doctors',
      'nurses',
      'receptionists',
      'accountants',
      'medical_technologists',
      'medical_representatives',
      'staff',
      'users',
      'permissions',
      'roles',
    ],
  },
  inventory: { name: 'Inventory & Catalog', tables: ['inventory_items', 'medicines', 'services', 'rooms', 'specializations'] },
  documents: { name: 'Documents', tables: ['documents'] },
  queue: { name: 'Queue Management', tables: ['queues'] },
  settings: { name: 'Settings', tables: ['settings'] },
  tenants: { name: 'Tenants', tables: ['tenants'] },
};

interface TableStats {
  name: string;
  count: number;
}

async function rows<T>(query: ReturnType<typeof sql>): Promise<T[]> {
  return [...((await getDb().execute(query)) as unknown as T[])];
}

function databaseLabel(): string {
  try {
    const url = new URL(process.env.DATABASE_URL ?? '');
    return `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
  } catch {
    return '(unparsable DATABASE_URL)';
  }
}

/** Every table of the app (the public schema; drizzle's migration log lives elsewhere). */
async function listTables(): Promise<string[]> {
  return (await rows<{ t: string }>(sql`select tablename as t from pg_tables where schemaname = 'public' order by tablename`)).map(
    (r) => r.t
  );
}

/** Row counts of every table, non-empty ones only, largest first. */
async function getTableStats(): Promise<TableStats[]> {
  const stats: TableStats[] = [];
  for (const table of await listTables()) {
    const [{ n }] = await rows<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table)}`);
    if (n > 0) stats.push({ name: table, count: n });
  }
  return stats.sort((a, b) => b.count - a.count);
}

/**
 * The tables plus every table that points at them through a foreign key, transitively:
 * Postgres can only empty a table together with the tables that reference it.
 */
async function withDependents(tables: string[]): Promise<string[]> {
  const fks = await rows<{ child: string; parent: string }>(sql`
    select c.relname as child, p.relname as parent
    from pg_constraint k
    join pg_class c on c.oid = k.conrelid
    join pg_class p on p.oid = k.confrelid
    join pg_namespace n on n.oid = c.relnamespace
    where k.contype = 'f' and n.nspname = 'public'`);
  const out = new Set(tables);
  let grew = true;
  while (grew) {
    grew = false;
    for (const { child, parent } of fks) {
      if (out.has(parent) && !out.has(child)) {
        out.add(child);
        grew = true;
      }
    }
  }
  return [...out];
}

/** Empty the tables in one statement (one transaction); returns the row counts they had. */
async function truncateTables(tables: string[], stats: TableStats[]): Promise<{ [key: string]: number }> {
  const deletionResults: { [key: string]: number } = {};
  for (const table of tables) deletionResults[table] = stats.find((s) => s.name === table)?.count ?? 0;
  if (tables.length) {
    await getDb().execute(sql`truncate ${sql.join(tables.map((t) => sql.identifier(t)), sql`, `)}`);
  }
  return deletionResults;
}

function countOf(stats: TableStats[], name: string): number {
  return stats.find((s) => s.name === name)?.count ?? 0;
}

async function resetAllTables(): Promise<boolean> {
  try {
    log('Connecting to database...', 'info');
    await getDb().execute(sql`select 1`);

    // Show current stats
    log('\nCurrent database statistics:', 'info');
    const stats = await getTableStats();
    if (stats.length === 0) {
      log('Database is already empty', 'info');
      return true;
    }

    console.log('\nTable Counts:');
    stats.forEach(({ name, count }) => {
      console.log(`  ${name}: ${count} rows`);
    });
    const total = stats.reduce((sum, s) => sum + s.count, 0);
    console.log(`\nTotal: ${total} rows across ${stats.length} tables\n`);

    // Confirmation
    // .env.local can hold production credentials (vercel env pull): show what is about to be wiped.
    log(`Database: ${databaseLabel()}`, 'warning');
    log('⚠️  WARNING: This will delete ALL data from the database!', 'warning');
    const confirm1 = await question('Type "RESET" to confirm: ');
    if (confirm1 !== 'RESET') {
      log('Reset cancelled', 'info');
      return false;
    }

    const confirm2 = await question('Are you absolutely sure? This cannot be undone! (yes/no): ');
    if (confirm2.toLowerCase() !== 'yes') {
      log('Reset cancelled', 'info');
      return false;
    }

    log('Emptying all tables (this may take a moment)...', 'info');
    const deletionResults = await truncateTables(await listTables(), stats);

    const totalDeleted = Object.values(deletionResults).reduce((sum, count) => sum + count, 0);

    log('Database reset complete', 'success');
    log(`Total rows deleted: ${totalDeleted}`, 'info');

    console.log('\nDeletion Summary:');
    Object.entries(deletionResults)
      .filter(([_, count]) => count > 0)
      .forEach(([table, count]) => {
        console.log(`  ${table}: ${count} rows`);
      });

    return true;
  } catch (error: any) {
    log(`Error resetting database: ${error.message}`, 'error');
    console.error(error);
    return false;
  }
}

async function cleanSelectiveTables(): Promise<boolean> {
  try {
    log('Connecting to database...', 'info');
    await getDb().execute(sql`select 1`);

    // Show current stats
    log('\nCurrent database statistics:', 'info');
    const stats = await getTableStats();
    if (stats.length === 0) {
      log('Database is already empty', 'info');
      return true;
    }

    log(`Database: ${databaseLabel()}`, 'warning');
    console.log('\nTable Counts:');
    stats.forEach(({ name, count }) => {
      console.log(`  ${name}: ${count} rows`);
    });

    // Show table groups
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('Available Table Groups:');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    const groupEntries = Object.entries(TABLE_GROUPS);
    groupEntries.forEach(([_, group], index) => {
      console.log(`${index + 1}. ${group.name} (${group.tables.length} tables)`);
      group.tables.forEach((table) => {
        console.log(`   - ${table}: ${countOf(stats, table)} rows`);
      });
      console.log();
    });

    console.log(`${groupEntries.length + 1}. Custom selection (choose specific tables)`);
    console.log(`${groupEntries.length + 2}. All tables\n`);

    const allTables = await listTables();
    const choice = await question('Select option (1-' + (groupEntries.length + 2) + '): ');
    const choiceNum = parseInt(choice);

    let selected: string[] = [];

    if (choiceNum >= 1 && choiceNum <= groupEntries.length) {
      // Selected a group
      const selectedGroup = groupEntries[choiceNum - 1][1];
      selected = selectedGroup.tables.filter((t) => allTables.includes(t));
      log(`\nSelected group: ${selectedGroup.name}`, 'info');
    } else if (choiceNum === groupEntries.length + 1) {
      // Custom selection
      console.log('\nAvailable tables:');
      allTables.forEach((table, index) => {
        console.log(`${index + 1}. ${table} (${countOf(stats, table)} rows)`);
      });

      const selections = await question('\nEnter table numbers (comma-separated, e.g., 1,3,5): ');
      const indices = selections.split(',').map((s) => parseInt(s.trim()) - 1);

      selected = [...new Set(indices.filter((idx) => idx >= 0 && idx < allTables.length).map((idx) => allTables[idx]))];

      if (selected.length === 0) {
        log('No valid tables selected', 'error');
        return false;
      }
    } else if (choiceNum === groupEntries.length + 2) {
      // All tables
      selected = allTables;
    } else {
      log('Invalid selection', 'error');
      return false;
    }

    const tablesToEmpty = await withDependents(selected);
    const dependents = tablesToEmpty.filter((t) => !selected.includes(t));

    // Show what will be deleted
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('Tables to be emptied:');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
    selected.forEach((table) => {
      console.log(`  ${table}: ${countOf(stats, table)} rows`);
    });
    const dependentsWithRows = dependents.filter((t) => countOf(stats, t) > 0);
    if (dependentsWithRows.length) {
      console.log('\n  Also emptied, because their rows point at the tables above:');
      dependentsWithRows.forEach((table) => {
        console.log(`  ${table}: ${countOf(stats, table)} rows`);
      });
    }
    const totalToDelete = tablesToEmpty.reduce((sum, t) => sum + countOf(stats, t), 0);
    console.log(`\nTotal: ${totalToDelete} rows\n`);

    // Confirmation
    log('⚠️  WARNING: This will delete the selected tables\' data!', 'warning');
    const confirm = await question('Type "DELETE" to confirm: ');
    if (confirm !== 'DELETE') {
      log('Deletion cancelled', 'info');
      return false;
    }

    log('Emptying selected tables...', 'info');
    const deletionResults = await truncateTables(tablesToEmpty, stats);

    const totalDeleted = Object.values(deletionResults).reduce((sum, count) => sum + count, 0);

    log('Deletion complete', 'success');
    log(`Total rows deleted: ${totalDeleted}`, 'info');

    console.log('\nDeletion Summary:');
    Object.entries(deletionResults)
      .filter(([_, count]) => count > 0)
      .forEach(([table, count]) => {
        console.log(`  ${table}: ${count} rows`);
      });

    return true;
  } catch (error: any) {
    log(`Error cleaning tables: ${error.message}`, 'error');
    console.error(error);
    return false;
  }
}

async function showStats(): Promise<void> {
  try {
    log('Connecting to database...', 'info');
    const stats = await getTableStats();

    if (stats.length === 0) {
      log('Database is empty', 'info');
      return;
    }

    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`Database Statistics (${databaseLabel()})`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    // Group by category
    const grouped: { [key: string]: TableStats[] } = {};

    Object.values(TABLE_GROUPS).forEach((group) => {
      group.tables.forEach((table) => {
        const stat = stats.find((s) => s.name === table);
        if (stat) {
          if (!grouped[group.name]) {
            grouped[group.name] = [];
          }
          grouped[group.name].push(stat);
        }
      });
    });

    // Add ungrouped tables
    const groupedNames = new Set(Object.values(TABLE_GROUPS).flatMap((g) => g.tables));
    const ungrouped = stats.filter((s) => !groupedNames.has(s.name));
    if (ungrouped.length > 0) {
      grouped['Other'] = ungrouped;
    }

    Object.entries(grouped).forEach(([category, categoryStats]) => {
      console.log(`\n${category}:`);
      categoryStats.forEach(({ name, count }) => {
        console.log(`  ${name.padEnd(36)} ${count.toLocaleString().padStart(10)} rows`);
      });
      const categoryTotal = categoryStats.reduce((sum, s) => sum + s.count, 0);
      console.log(`  ${'Total'.padEnd(36)} ${categoryTotal.toLocaleString().padStart(10)} rows`);
    });

    const total = stats.reduce((sum, s) => sum + s.count, 0);
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`Grand Total: ${total.toLocaleString()} rows across ${stats.length} tables`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  } catch (error: any) {
    log(`Error getting statistics: ${error.message}`, 'error');
    console.error(error);
  }
}

async function finish(code: number): Promise<never> {
  rl.close();
  await closeDb();
  process.exit(code);
}

async function main() {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('🗑️  Database Reset & Clean Script');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  if (!process.env.DATABASE_URL) {
    log('DATABASE_URL is not set (.env.local or the environment)', 'error');
    await finish(1);
  }

  // Check command line arguments
  const args = process.argv.slice(2);

  if (args.includes('--stats') || args.includes('-s')) {
    await showStats();
    await finish(0);
  }

  if (args.includes('--all') || args.includes('-a')) {
    await finish((await resetAllTables()) ? 0 : 1);
  }

  if (args.includes('--selective') || args.includes('-sel')) {
    await finish((await cleanSelectiveTables()) ? 0 : 1);
  }

  // Interactive mode
  console.log('Select an option:');
  console.log('  1. Show database statistics');
  console.log('  2. Reset all tables (delete everything)');
  console.log('  3. Clean selective tables');
  console.log('  4. Exit\n');

  const choice = await question('Enter option (1-4): ');

  switch (choice) {
    case '1':
      await showStats();
      break;
    case '2':
      await resetAllTables();
      break;
    case '3':
      await cleanSelectiveTables();
      break;
    case '4':
      log('Exiting...', 'info');
      break;
    default:
      log('Invalid option', 'error');
  }

  await finish(0);
}

// Run the script
main().catch(async (error) => {
  console.error('\n❌ Script failed:', error);
  await finish(1);
});
