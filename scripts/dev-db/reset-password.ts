/**
 * Resets local dev staff logins to DEV_PASSWORD from .env.local, so the password never drifts.
 * Local Docker database only (guard.ts). Also clears 2FA and "must set password".
 *
 *   pnpm db:local:reset-password admin1@my-clinic.dev   # one account
 *   pnpm db:local:reset-password --all                  # every *.dev staff login
 *
 * --to <url> (or DEV_DB_TARGET_URL) picks another local database than DATABASE_URL.
 */

import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
dotenv.config();

import bcrypt from 'bcryptjs';
import postgres from 'postgres';
import { assertLocalPgDatabase, describePgUrl } from './guard';
import { devPassword } from './scrub';

async function main() {
  const args = process.argv.slice(2);
  const to = args.indexOf('--to');
  const url =
    to >= 0
      ? assertLocalPgDatabase(args[to + 1], '--to')
      : process.env.DEV_DB_TARGET_URL
        ? assertLocalPgDatabase(process.env.DEV_DB_TARGET_URL, 'DEV_DB_TARGET_URL')
        : assertLocalPgDatabase(process.env.DATABASE_URL);
  const all = args.includes('--all');
  const email = args.find((a, i) => !a.startsWith('--') && (to < 0 || i !== to + 1))?.trim().toLowerCase();
  if (!all && !email) {
    console.error('Usage: pnpm db:local:reset-password <email> | --all');
    process.exit(1);
  }
  if (!process.env.DEV_PASSWORD) console.warn('⚠️  DEV_PASSWORD is not set in .env.local; using the default "devpassword".');

  const hash = await bcrypt.hash(devPassword(), 10);
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  let count: number;
  try {
    // Plain SQL: no app code, so nothing sends an email or logs the change.
    const result = await sql`
      update users set
        password = ${hash}, must_set_password = false, status = 'active', totp_enabled = false, revoked_sessions = '[]'::jsonb,
        totp_secret = null, totp_pending_secret = null, invite_token_hash = null, invite_expires_at = null,
        temp_password = null, temp_password_expires_at = null
      where ${all ? sql`email ilike '%.dev'` : sql`lower(email) = ${email!}`}`;
    count = result.count;
  } finally {
    await sql.end();
  }

  if (!count) {
    console.error(`❌  No user matched ${all ? '*.dev' : email} in ${describePgUrl(url)}.`);
    process.exit(1);
  }
  console.log(`✅  Reset ${count} login(s) in ${describePgUrl(url)} to DEV_PASSWORD from .env.local.`);
}

main().catch((err) => {
  console.error(`❌  ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
