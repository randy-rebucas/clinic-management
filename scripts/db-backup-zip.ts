/**
 * The db:backup dump, zipped: pnpm db:backup:zip [label]  (production: pnpm prod db:backup:zip).
 *
 * Writes backups/backup[-label]-<time>.zip holding one pg_dump custom-format file. The dump is
 * already compressed; the zip is for handing the file around. Restore: `pnpm db:restore <zip>
 * --confirm`, or load it into the local database with `pnpm db:local:refresh <zip>`.
 */

import { config } from 'dotenv';
import { resolve, join } from 'path';
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { backupName, dumpToFile } from './pg-tools';
import { describePgUrl } from './dev-db/guard';

config({ path: resolve(process.cwd(), '.env.local') });
config({ path: resolve(process.cwd(), '.env') });

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('❌  DATABASE_URL is not set in .env.local / .env');
  process.exit(1);
}

const label = process.argv.slice(2).find((a) => !a.startsWith('--')) || '';
const dumpName = backupName(label, 'dump');

const outputDir = resolve(process.cwd(), 'backups');
mkdirSync(outputDir, { recursive: true });
const zipPath = join(outputDir, dumpName.replace(/\.dump$/, '.zip'));

const work = mkdtempSync(join(tmpdir(), 'db-backup-'));

function run(cmd: string, args: string[], cwd?: string) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} exited with code ${r.status}`);
}

async function main() {
  console.log(`📦  Dumping ${describePgUrl(DATABASE_URL!)}…`);
  await dumpToFile(DATABASE_URL!, join(work, dumpName), ['--exclude-table-data=backup_records']);

  console.log('🗜️   Zipping…');
  // bsdtar (Windows 10+, macOS) writes zip with -a; elsewhere fall back to Info-ZIP. On Windows call
  // its own tar by path: Git Bash puts GNU tar first, which reads "C:\..." as a remote host.
  if (process.platform === 'linux') run('zip', ['-q', zipPath, dumpName], work);
  else if (process.platform === 'win32') run(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-c', '-f', zipPath, dumpName], work);
  else run('tar', ['-a', '-c', '-f', zipPath, dumpName], work);

  const sizeMB = (statSync(zipPath).size / 1024 / 1024).toFixed(2);
  console.log(`\n✅  Backup written to: ${zipPath} (${sizeMB} MB)`);
  console.log('ℹ️   Contains password hashes and patient data — store it encrypted.');
}

main()
  .catch((err) => {
    console.error('❌  Backup failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => rmSync(work, { recursive: true, force: true }));
