/**
 * Restore a db:backup / db:backup:zip file into DATABASE_URL, replacing what the backup contains.
 *
 *   pnpm db:restore backups/backup-<time>.dump --confirm
 *   pnpm db:restore backups/backup-<time>.zip --confirm
 *
 * Runs pg_restore --clean in ONE transaction: any error (for example a table the target has
 * gained since the backup still referencing one being replaced) rolls everything back and leaves
 * the database as it was. Objects the backup doesn't contain are left alone; run `pnpm db:migrate`
 * afterwards when the backup is older than the current schema.
 *
 * For the local dev database, `pnpm db:local:refresh <file>` (recreate + anonymize) is usually
 * what you want instead.
 */

import { config } from 'dotenv';
import { resolve } from 'path';
import { existsSync, statSync } from 'fs';
import readline from 'readline';
import { databaseName, dumpFileOf, restoreFromFile } from './pg-tools';
import { describePgUrl } from './dev-db/guard';

config({ path: resolve(process.cwd(), '.env.local') });
config({ path: resolve(process.cwd(), '.env') });

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('❌  DATABASE_URL is not set in .env.local / .env');
  process.exit(1);
}

const args = process.argv.slice(2);
const filePath = args.find((a) => !a.startsWith('--'));
const confirmed = args.includes('--confirm');
if (!filePath) {
  console.error('❌  Usage: pnpm db:restore <backup .dump or .zip> --confirm');
  process.exit(1);
}

const absolutePath = resolve(process.cwd(), filePath);
if (!existsSync(absolutePath)) {
  console.error(`❌  File not found: ${absolutePath}`);
  process.exit(1);
}

function question(q: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) =>
    rl.question(q, (answer) => {
      rl.close();
      res(answer);
    })
  );
}

async function main() {
  const target = DATABASE_URL!;
  const name = databaseName(target);
  const stat = statSync(absolutePath);

  console.log('\n📦  Restore');
  console.log(`   File     : ${absolutePath}`);
  console.log(`   Size     : ${(stat.size / 1024 / 1024).toFixed(2)} MB, written ${stat.mtime.toISOString()}`);
  console.log(`   Target   : ${describePgUrl(target)}`);

  if (!confirmed) {
    console.error('\n❌  Refusing to restore without --confirm.');
    process.exit(1);
  }

  const answer = await question(`\n⚠️   This REPLACES the tables in the backup. Type the database name (${name}) to continue: `);
  if (answer.trim() !== name) {
    console.log('Aborted.');
    process.exit(0);
  }

  const { dump, cleanup } = dumpFileOf(absolutePath);
  try {
    const code = await restoreFromFile(target, dump, ['--clean', '--if-exists', '--single-transaction', '--exit-on-error']);
    if (code !== 0) {
      console.error(`\n❌  pg_restore failed (exit ${code}); the transaction was rolled back, nothing changed.`);
      process.exit(1);
    }
  } finally {
    cleanup();
  }
  console.log('\n✅  Restore completed. If the backup predates the current schema, run: pnpm db:migrate');
}

main().catch((err) => {
  console.error('❌  Restore failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
