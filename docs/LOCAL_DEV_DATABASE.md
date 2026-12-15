# Local development database

Local development runs against PostgreSQL 17 in Docker, loaded from a copy of production **with personal data and secrets removed**. Production is only touched on purpose, through `pnpm prod <script>`.

## How it fits together

| File | Points at | Used by |
|---|---|---|
| `.env.local` | `DATABASE_URL=postgres://clinic:clinic@127.0.0.1:5432/clinic_management` (Docker) | `pnpm dev` and every `pnpm db:*` script |
| `.env.prod.local` | the production Neon database (`DATABASE_URL`) and live integrations | `pnpm prod <script>`, and `pnpm db:local:refresh` reads its `DATABASE_URL` as the copy source |

Both files are gitignored (`.env*.local`). The production file is deliberately **not** called `.env.production.local`, because `next build` / `next start` load that one automatically.

`.env.local` also has its own `SESSION_SECRET` and `ENCRYPTION_KEY`, and leaves Resend, PayPal and web push unset. Nothing in local dev can email, charge or notify a real person, and a production secret left in the data can't be decrypted locally.

## First-time setup

Needs Docker. `pg_dump` / `pg_restore` run inside the `clinic-postgres` container, so no local PostgreSQL install is needed (a local version 17 or newer is used if it is on PATH).

1. Put the production settings in `.env.prod.local`, and point `.env.local` at the Docker database with fresh secrets. `.env.example` lists every variable.
2. `pnpm db:pg:up` starts PostgreSQL 17, listening on this machine only.
3. `pnpm db:local:refresh` copies production straight into the local database (`pg_dump | pg_restore`, nothing written to disk), anonymizes it and applies any newer migrations.
4. `pnpm dev`, then open `http://<clinic-subdomain>.localhost:3000/login`.

To work from a backup file instead of copying production live: `pnpm prod db:backup` (or `db:backup:zip`), then `pnpm db:local:refresh backups/<file>`.

## Signing in

Every staff account becomes `<role><n>@<clinic-subdomain>.dev` with password **`devpassword`** (set by `DEV_PASSWORD` in `.env.local`; reset one login with `pnpm db:local:reset-password <email>`, or `--all`). 2FA and "must set password" are switched off. `db:local:refresh` prints the full list, for example:

```
my-clinic      admin          admin1@my-clinic.dev
kidz-klinika   receptionist   receptionist1@kidz-klinika.dev
```

Medical reps have no clinic and become `medicalrepresentative<n>@platform.dev`.

## Commands

| Command | What it does |
|---|---|
| `pnpm db:pg:up` / `db:pg:down` | start / stop the container (data is kept in the `clinic-postgres-data` volume) |
| `pnpm db:local:refresh` | replace the local database with a copy of production, scrub it, run `db:migrate` |
| `pnpm db:local:refresh <file>` | the same from a `db:backup` `.dump` or `db:backup:zip` `.zip` instead |
| `pnpm db:local:refresh --from <url>` | the same from another Postgres database (or set `SOURCE_DATABASE_URL`) |
| `pnpm db:local:scrub` | scrub what's already loaded again (safe to repeat) |
| `pnpm db:local:reset-password <email>` / `--all` | set the dev password again on one / every `*.dev` login |
| `pnpm prod <script> [args]` | run any package script against production; shows the database and asks `y/N` (`--yes` skips the question) |

Examples: `pnpm prod db:backup`, `pnpm prod db:migrate`, `pnpm prod db:cleanup:notifications`.

The refresh, scrub and reset-password write to `DATABASE_URL` from `.env.local`. `--to <url>` (or `DEV_DB_TARGET_URL`) points them at another database, such as a scratch copy for testing a scrub change. Either way they refuse to run unless the target is a Postgres server on this machine (`scripts/dev-db/guard.ts`), so `pnpm prod db:local:refresh` stops before writing anything.

## What the scrub changes

`scripts/dev-db/scrub.ts`, plain SQL in one transaction (no app code runs, so nothing sends an invite email; a failure leaves the database unchanged). Fake values are derived from each row's id, so a rerun gives the same names:

- **Patients:** fake names, `0900…` phone numbers, `@dev.local` emails, a generic address, and birth dates moved within the same year. Contacts, government and PhilHealth IDs, discount ID numbers, credentials, profile photos and free-text notes are removed. Clinical data and the patient code are kept.
- **Staff and medical reps:** fake names and contacts, dev logins, license, PTR, S2 and employee numbers replaced, signature images and rep payment references removed.
- **Copied names** on queues, invoices (`billed_to`), HMO claims, rep visits and digital signatures follow the fake names.
- **Secrets and outbound links:** payment account keys, platform secrets, webhook endpoints (disabled), third-party lab keys, activation codes, feedback tokens and teleconsult rooms are removed. OTPs, SMS logs, refresh tokens, nonces, webhook deliveries, devices, push subscriptions, API keys, share links, pay links and audit-log archive records (they point at production files) are emptied. Clinics' SMS and email sending is switched off.
- **Files:** uploaded attachments are deleted or cleared, and documents point at a placeholder instead of Cloudinary.
- **Logs and messages:** audit logs lose IP, user agent, change details and query strings, and keep only "action resource" as the description. Chat, patient messages, survey comments and support messages are redacted.

It finishes with a **self-check**. Besides checking specific columns, it scans every text and JSON column of every table for an email, PH mobile number or Cloudinary link that isn't one of the scrub's own, and fails if it finds one. If you add a table or column that holds personal data, add it to the scrub; the scan will tell you if you forget.

What stays: clinical narrative (SOAP notes, diagnoses, lab values), de-identified through the patient changes. A name typed inside such free text is the remaining risk, so treat the local database as sensitive anyway.

## Handling backups

`backups/*.dump` and `backups/*.zip` contain **real** patient data and password hashes. Keep them on an encrypted disk, never commit or share them, and delete old ones once the local database is refreshed. `db:local:refresh` deletes its unzipped copy as soon as the restore is done; the default live copy never touches the disk.
