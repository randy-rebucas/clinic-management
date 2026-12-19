/**
 * pg_dump / pg_restore for the database scripts (db:backup, db:backup:zip, db:restore,
 * db:local:refresh).
 *
 * Uses the client tools on PATH when they are version 17 or newer, otherwise runs them inside the
 * local Docker container (clinic-postgres, image postgres:17; override with PG_TOOLS_CONTAINER).
 * Dumps and restores stream through stdin/stdout, so file paths never have to exist inside the
 * container. The password goes in PGPASSWORD, never on the command line.
 *
 * Through Docker, "localhost" / "127.0.0.1" mean the container itself, which is the local server
 * when the URL uses port 5432 (docker-compose.yml). Remote URLs (Neon) work as they are.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import postgres from 'postgres';

export type PgTool = 'pg_dump' | 'pg_restore';

const CONTAINER = process.env.PG_TOOLS_CONTAINER || 'clinic-postgres';
const MIN_MAJOR = 17;

let viaDocker: boolean | undefined;

/** Whether the tools run through `docker exec` (no new enough pg_dump on PATH). */
function runsInDocker(): boolean {
  if (viaDocker !== undefined) return viaDocker;
  const r = spawnSync('pg_dump', ['--version'], { encoding: 'utf8' });
  const major = Number(/(\d+)\.\d+/.exec(r.stdout ?? '')?.[1] ?? 0);
  viaDocker = r.status !== 0 || major < MIN_MAJOR;
  return viaDocker;
}

/** The URL without its password, and the password (for PGPASSWORD). */
function splitPassword(url: string): { url: string; password: string } {
  const u = new URL(url);
  const password = decodeURIComponent(u.password);
  u.password = '';
  return { url: u.toString(), password };
}

function start(tool: PgTool, args: string[], url: string, stdin: 'pipe' | 'ignore', stdout: 'pipe' | 'inherit'): ChildProcess {
  const conn = splitPassword(url);
  const env = { ...process.env, PGPASSWORD: conn.password };
  const full = [...args, `--dbname=${conn.url}`];
  const child = runsInDocker()
    ? spawn('docker', ['exec', '-i', '-e', 'PGPASSWORD', CONTAINER, tool, ...full], { env, stdio: [stdin, stdout, 'inherit'] })
    : spawn(tool, full, { env, stdio: [stdin, stdout, 'inherit'] });
  return child;
}

function exitCode(child: ChildProcess, tool: string): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', (err) =>
      reject(
        new Error(
          `${tool} could not start (${err.message}). Start Docker (pnpm db:pg:up) or install the PostgreSQL ${MIN_MAJOR} client tools.`
        )
      )
    );
    child.once('close', (code) => resolve(code ?? 1));
  });
}

/** Options every dump uses: custom format (compressed, restorable selectively), no owners or grants. */
export const DUMP_ARGS = ['--format=custom', '--no-owner', '--no-acl'];

/** Options every restore uses: objects owned by whoever restores, no grants. */
export const RESTORE_ARGS = ['--no-owner', '--no-acl'];

/** pg_dump `url` into `file`. */
export async function dumpToFile(url: string, file: string, extra: string[] = []): Promise<void> {
  const child = start('pg_dump', [...DUMP_ARGS, ...extra], url, 'ignore', 'pipe');
  const out = fs.createWriteStream(file);
  child.stdout!.pipe(out);
  const [code] = await Promise.all([
    exitCode(child, 'pg_dump'),
    new Promise<void>((resolve, reject) => out.once('finish', resolve).once('error', reject)),
  ]);
  if (code !== 0) throw new Error(`pg_dump exited with code ${code}`);
}

/** pg_restore `file` into `url`. Returns the exit code (1 = some statements failed, see stderr). */
export async function restoreFromFile(url: string, file: string, extra: string[] = []): Promise<number> {
  const child = start('pg_restore', [...RESTORE_ARGS, ...extra], url, 'pipe', 'inherit');
  fs.createReadStream(file).pipe(child.stdin!);
  return exitCode(child, 'pg_restore');
}

/** pg_dump `source` straight into pg_restore on `target`, without a file in between. */
export async function copyDatabase(source: string, target: string, restoreExtra: string[] = []): Promise<number> {
  const dump = start('pg_dump', DUMP_ARGS, source, 'ignore', 'pipe');
  const restore = start('pg_restore', [...RESTORE_ARGS, ...restoreExtra], target, 'pipe', 'inherit');
  dump.stdout!.pipe(restore.stdin!);
  const [dumpCode, restoreCode] = await Promise.all([exitCode(dump, 'pg_dump'), exitCode(restore, 'pg_restore')]);
  if (dumpCode !== 0) throw new Error(`pg_dump exited with code ${dumpCode}`);
  return restoreCode;
}

/** The database name in a URL (letters, digits and underscores only, so it can be quoted safely). */
export function databaseName(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Unsupported database name "${name}"`);
  return name;
}

/** Drop and recreate the database `url` names (connects to the server's `postgres` database). */
export async function recreateDatabase(url: string): Promise<void> {
  const name = databaseName(url);
  const admin = new URL(url);
  admin.pathname = '/postgres';
  const sql = postgres(admin.toString(), { max: 1, onnotice: () => {} });
  try {
    await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await sql.unsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await sql.end();
  }
}

/** Timestamped backup file name: backup[-label]-<time>.<ext> */
export function backupName(label: string, ext: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  return label ? `backup-${label.replace(/[^a-z0-9]/gi, '_')}-${timestamp}.${ext}` : `backup-${timestamp}.${ext}`;
}

/**
 * The dump file to restore: `file` itself, or the one .dump inside a .zip from db:backup:zip
 * (extracted to a temp folder; call `cleanup` when done, as it holds real data).
 */
export function dumpFileOf(file: string): { dump: string; cleanup: () => void } {
  if (!/\.zip$/i.test(file)) return { dump: file, cleanup: () => {} };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'db-restore-'));
  const cleanup = () => fs.rmSync(work, { recursive: true, force: true });
  try {
    // Windows' own bsdtar reads zips and C:\ paths; Git Bash's GNU tar does neither.
    const r =
      process.platform === 'win32'
        ? spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', work], { stdio: 'inherit' })
        : spawnSync('unzip', ['-q', file, '-d', work], { stdio: 'inherit' });
    if (r.error || r.status !== 0) throw new Error(`Could not unzip ${file}`);
    const dumps = fs.readdirSync(work).filter((f) => f.endsWith('.dump'));
    if (dumps.length !== 1) {
      throw new Error(`${file} holds ${dumps.length} .dump files (expected one from db:backup:zip). Older MongoDB backups can't be restored into Postgres.`);
    }
    return { dump: path.join(work, dumps[0]), cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
