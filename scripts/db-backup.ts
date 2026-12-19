/**
 * Whole-database backup of Postgres (DATABASE_URL): pg_dump in custom format, which is compressed
 * and restores with `pnpm db:restore`.
 *
 *   pnpm db:backup [label]          local database (.env.local)
 *   pnpm prod db:backup [label]     production
 *
 * Writes backups/backup[-label]-<time>.dump. The data of backup_records (the clinics' own in-app
 * backups, already copies) is left out; the table itself is kept.
 */

import { config } from 'dotenv';
import { resolve } from 'path';
import { mkdirSync, statSync, rmSync } from 'fs';
import { backupName, dumpToFile } from './pg-tools';
import { describePgUrl } from './dev-db/guard';

config({ path: resolve(process.cwd(), '.env.local') });
config({ path: resolve(process.cwd(), '.env') });

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('❌  DATABASE_URL is not set in .env.local / .env');
  process.exit(1);
}

// Optional label from CLI: pnpm db:backup my-label
const label = process.argv.slice(2).find((a) => !a.startsWith('--')) || '';

async function main() {
  const outputDir = resolve(process.cwd(), 'backups');
  mkdirSync(outputDir, { recursive: true });
  const outputPath = resolve(outputDir, backupName(label, 'dump'));

  console.log(`📦  Dumping ${describePgUrl(DATABASE_URL!)}…`);
  try {
    await dumpToFile(DATABASE_URL!, outputPath, ['--exclude-table-data=backup_records']);
  } catch (err) {
    rmSync(outputPath, { force: true });
    throw err;
  }

  const sizeMB = (statSync(outputPath).size / 1024 / 1024).toFixed(2);
  console.log(`\n✅  Backup written to: ${outputPath} (${sizeMB} MB)`);
  console.log('   Restore with: pnpm db:restore <file> --confirm');
  console.log('\nℹ️   This file contains password hashes and patient data — store it encrypted.');
}

main().catch((err) => {
  console.error('❌  Backup failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
