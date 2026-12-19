/**
 * Copies a Postgres database (production by default) into the local Docker database and
 * anonymizes it (scrub.ts). Only writes to a database on this machine (guard.ts).
 * See docs/LOCAL_DEV_DATABASE.md.
 *
 *   pnpm db:local:refresh                          # copy production (DATABASE_URL in .env.prod.local)
 *   pnpm db:local:refresh backups/backup-<t>.dump  # load a db:backup / db:backup:zip file instead
 *   pnpm db:local:refresh --from <postgres-url>    # copy another database (or SOURCE_DATABASE_URL)
 *   pnpm db:local:scrub                            # scrub what's already loaded, no copy
 *
 * The target is DATABASE_URL from .env.local; --to <url> (or DEV_DB_TARGET_URL) picks another
 * local database, e.g. a scratch one.
 */

import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { spawnSync } from 'child_process';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
dotenv.config();

import postgres from 'postgres';
import { assertLocalPgDatabase, describePgUrl } from './guard';
import { scrubDatabase, devPassword } from './scrub';
import { copyDatabase, dumpFileOf, recreateDatabase, restoreFromFile } from '../pg-tools';

const args = process.argv.slice(2);
const SCRUB_ONLY = args.includes('--scrub-only');

function flag(name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const positional = args.filter((a, i) => !a.startsWith('--') && !['--from', '--to'].includes(args[i - 1]));

/** Production's DATABASE_URL, read from .env.prod.local without loading the rest of it. */
function prodDatabaseUrl(): string {
  const file = path.resolve(process.cwd(), '.env.prod.local');
  const url = fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file)).DATABASE_URL : undefined;
  if (!url) {
    console.error('❌  No source: put production\'s DATABASE_URL in .env.prod.local, or pass --from <url> or a backup file.');
    process.exit(1);
  }
  return url;
}

async function main() {
  const target = flag('--to')
    ? assertLocalPgDatabase(flag('--to'), '--to')
    : process.env.DEV_DB_TARGET_URL
      ? assertLocalPgDatabase(process.env.DEV_DB_TARGET_URL, 'DEV_DB_TARGET_URL')
      : assertLocalPgDatabase(process.env.DATABASE_URL);

  if (!SCRUB_ONLY) {
    const file = positional[0] ? path.resolve(positional[0]) : undefined;
    const source = file ? undefined : (flag('--from') ?? process.env.SOURCE_DATABASE_URL ?? prodDatabaseUrl());
    if (source && describePgUrl(source) === describePgUrl(target)) {
      console.error('❌  Source and target are the same database.');
      process.exit(1);
    }
    console.log(`Source:   ${file ?? describePgUrl(source!)}`);
    console.log(`Target:   ${describePgUrl(target)}  (will be replaced)\n`);

    await recreateDatabase(target);
    let code: number;
    if (file) {
      const { dump, cleanup } = dumpFileOf(file);
      try {
        code = await restoreFromFile(target, dump);
      } finally {
        // An unzipped dump holds real patient data.
        cleanup();
      }
    } else {
      code = await copyDatabase(source!, target);
    }
    // pg_restore exits 1 for any failed statement, often harmless (an extension or comment the
    // local server can't create); the count below and the scrub's self-check catch a broken copy.
    if (code !== 0) console.warn(`⚠️  pg_restore reported errors (exit ${code}); see above.`);
    console.log('Copied.');
  }

  const sql = postgres(target, { max: 1, onnotice: () => {} });
  try {
    const [{ n }] = await sql`select count(*)::int as n from users`.catch(() => [{ n: -1 }]);
    if (n < 0) throw new Error(`${describePgUrl(target)} has no users table; the copy failed.`);

    console.log('\nScrubbing personal data and secrets…');
    const { logins, problems } = await scrubDatabase(sql);
    if (problems.length) {
      console.error('\n❌  Self-check found data that still looks real:');
      for (const p of problems) console.error(`   - ${p}`);
      process.exit(1);
    }
    console.log('\n✅  Self-check clean.');

    if (!SCRUB_ONLY) {
      // Production can be a migration or two behind this branch.
      console.log('\nApplying any newer migrations…');
      // pnpm is a .cmd shim on Windows, which only starts through a shell (fixed command, no user input).
      const r = spawnSync('pnpm -s db:migrate', { stdio: 'inherit', shell: true, env: { ...process.env, DATABASE_URL: target } });
      if (r.status !== 0) console.warn('⚠️  pnpm db:migrate failed; run it yourself.');
    }

    console.log('');
    console.log(`Staff logins (password for all: ${devPassword()}). Open http://<clinic>.localhost:3000/login`);
    for (const l of logins) console.log(`  ${l.clinic.padEnd(20)} ${l.role.padEnd(22)} ${l.email}`);
  } finally {
    await sql.end();
  }
}

main().catch((err) => {
  console.error(`❌  ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
