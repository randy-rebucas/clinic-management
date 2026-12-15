# PostgreSQL cutover runbook

Moves production from MongoDB Atlas to Neon PostgreSQL in one maintenance window. It is written
for the person running the cutover, start to finish, in order. Background and per-domain notes:
[postgres-migration/PROGRESS.md](postgres-migration/PROGRESS.md).

**Shape of the window:** turn on maintenance mode (every request answers 503, so nothing writes
to Mongo) → take a final Mongo backup → copy Mongo into Neon → verify → deploy the Postgres build,
still in maintenance → smoke-test it through the bypass → open.

**Length:** about 60 minutes. The copy itself took 69 s on a full local copy. Your two rehearsals
against Neon (section 2) give the real number. If a rehearsal copy takes over 15 minutes, lengthen
the window to match.

**The one rule:** until the moment you open (section 4), rollback is free: Mongo was never
written to, so you promote the old deployment and you are back. **After you open, there is no way
back to Mongo** without losing what clinics entered since. So nothing gets opened that failed a
check.

---

## 0. Decisions to settle first

| # | Decision | Where it bites |
|---|---|---|
| 1 | **Fix the 3 bad patients in prod Mongo**, or accept losing them: two have impossible birth years, one has sex `unknown`. `pnpm prod db:pg:copy --dry` writes nothing to Postgres and lists them in `backups/pg-migrate-rejects/patients.jsonl`. | Unfixed, the copy rejects them and the foreign keys to them are left `NOT VALID`. Locally that's 49 orphan rows (their visits, invoices, …). A rejected patient who uses eMCR is signed out for good. Fix in Mongo before the rehearsal. |
| 2 | **Duplicate rep emails** in Mongo (rep email is now unique across all clinics). Query in 1.4. | One duplicate fails the copy of `medical_representatives`. Merge or delete before the rehearsal. |
| 3 | **Window time.** Recommended: **Sunday 20:15–21:15 Manila (12:15–13:15 UTC)**. | Sunday is the quietest day by far (23 audit entries in 60 days vs ~1,000 on a Monday). Starting at 20:15 lets the 20:00 medication-reminder cron finish first. Every cron skipped inside the window re-scans on its next run (section 4.3). |
| 4 | **Neon region and plan.** Same region as the Vercel functions (Vercel → Settings → Functions → Region; nothing in `vercel.json` pins it). Paid plan, not Free: Free suspends compute when idle (cold starts) and keeps little restore history. | Different regions add a cross-region round trip to every query. Moving both to Singapore (`sin1` / `aws-ap-southeast-1`) to sit closer to the clinics is a separate improvement; don't combine it with the cutover. |
| 5 | **How `feat/postgres` reaches `main`.** Merge `main` **into** `feat/postgres` before the first rehearsal (section 1.6), so that in the window `feat/postgres` goes onto `main` without conflicts. It must be on `main` by the end of the window. | Vercel deploys `main` to production. If main still holds the Mongo code, the next push to main sends production back to Mongo while the data is in Postgres. |

---

## 1. One week before

### 1.1 Ship maintenance mode to production now, switched off
The Mongo build that is live during the window must already contain maintenance mode. It is three
self-contained files that are the same on both branches: `lib/maintenance.ts`, the block marked
`0.` in `proxy.ts`, and `__tests__/lib/proxy-maintenance.test.ts`. Put them on `main` in a small
PR of their own and deploy. They have no effect until `MAINTENANCE_MODE` is set.

Check on production: `curl -I https://<your domain>/` is still `200`.

### 1.2 Neon
1. Create the project (decision 4). Keep the default branch, `main`, for production.
2. Copy two connection strings from Connect:
   - **Pooled** (`-pooler` in the host): this is what Vercel uses.
   - **Direct** (no `-pooler`): for migrations and the copy, which need a real session.
3. Turn on point-in-time restore history (as long as the plan allows; 7 days or more).

### 1.3 `.env.prod.local` (gitignored, on the machine that runs the copy)
```
MONGODB_URI=<Atlas prod connection string>
DATABASE_URL=<Neon DIRECT connection string>
```
`pnpm prod <script>` reads this file, prints both targets and asks before running.

### 1.4 Clean the Mongo data (decisions 1 and 2)
- Fix the 3 patients in Atlas (Data Explorer, or `mongosh`).
- Duplicate rep emails (Atlas → Collections → `medicalrepresentatives` → Aggregation):
  ```js
  [{ $group: { _id: { $toLower: { $trim: { input: "$email" } } }, n: { $sum: 1 }, ids: { $push: "$_id" } } },
   { $match: { n: { $gt: 1 } } }]
  ```
  Empty result: nothing to do. Otherwise merge each pair (combine their clinics; move their visits,
  deliveries and referral codes to the one you keep) or delete the stale one.
- Lab order codes: if `db:migrate:lab-order-codes` was never run on prod, run it from a `main`
  checkout: `pnpm prod db:migrate:lab-order-codes`. Without it, old lab tests copy with an empty
  order code.

- Users switched off the old way: the copy turns `isActive: false` into status `inactive`, so they
  stay locked out. To see them first (`users` collection): `{ isActive: false, status: "active" }`.

### 1.5 Bypass token
```
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```
Save it in your password manager. It's 32 characters; anything under 24 is ignored and gives no
bypass at all.

### 1.6 Merge `main` into `feat/postgres`
Do this before rehearsing, so you rehearse the code you will ship. On 2026-12-15 it gave 9
conflicts, all in the online-voucher files that were already ported:
`lib/emcr/{activation,online-vouchers,voucher-purchase}.ts`, `lib/paymongo-apply.ts`,
`app/api/platform/emcr-accounts/route.ts`, `app/api/platform/vouchers/online/[id]/route.ts` and
three voucher tests. Keep the `feat/postgres` side, after checking that `main` has nothing newer in
them. Then run `pnpm typecheck`, `pnpm test`, `pnpm test:int` and `pnpm build`.

From here until the cutover, anything merged to `main` must be merged into `feat/postgres` too, and
ported if it touches the database.

---

## 2. Rehearse twice (in the days before)
Use a Neon **branch** named `rehearsal`, never `main`. Point `DATABASE_URL` in `.env.prod.local` at
that branch's direct string for the rehearsal, then put it back afterwards.

1. `pnpm prod db:migrate` applies `drizzle/0000`…`0005` (schema, plus the database's 30 s statement
   timeout).
2. `pnpm prod db:pg:copy`, and **time it**. It truncates every table and loads them again, so a
   re-run is safe, also after one that was interrupted: the foreign keys a dead run dropped are
   saved in the database and put back by the next. The copy lifts the statement timeout for itself.
3. Read the end of the output:
   - **Rejects** (in `backups/pg-migrate-rejects/`): should be empty once 1.4 is done. Each line
     names the document and the reason.
   - **NOT VALID foreign keys / orphans:** should be none. Orphans mean rejected parents.
4. `pnpm prod db:pg:verify`, then `pnpm prod db:pg:verify-money`. Both must exit 0 (rows
   in every table, sampled field-by-field round trips, all foreign keys present and without orphans,
   per-clinic invoice and payment sums). Rejected documents fail `db:pg:verify`; if you accepted
   losing them (decision 1), add `--allow-rejects`. Their orphans still show, and only those may.
5. Refresh planner statistics (the copy bypasses autovacuum's first pass):
   ```
   docker exec clinic-postgres psql "<direct url>" -c "SET statement_timeout = 0" -c "VACUUM ANALYZE"
   ```
6. Deploy a **preview** of `feat/postgres` with the rehearsal branch's pooled string as its
   `DATABASE_URL` (Vercel → Settings → Environment Variables → Preview, scoped to the branch). Run
   the smoke test (appendix A) on it, plus the eMCR and eMedRoute apps against the preview URL if
   you can build them that way.
7. Write down: copy time, verify results, anything odd. A second rehearsal on a fresh copy must
   come out the same.

---

## 3. Day of the cutover

### 3.1 T−60 min: prepare
- Tell the clinics: in-app announcement (platform console → Announcements) and email. Something
  like: "MyClinicSoft will be unavailable on Sunday from 8:15 to 9:15 PM for an upgrade. Please
  finish entries before then."
- Nobody merges or deploys anything else today.
- Neon `main` branch: empty, then `pnpm prod db:migrate` with `.env.prod.local` pointing at its
  **direct** string. Check it ends with "migrations applied successfully".
- In Vercel → Settings → Environment Variables → **Production**, add (they take effect only on the
  next deployment):
  - `DATABASE_URL` = Neon **pooled** string. The Mongo build ignores it.
  - `MAINTENANCE_UNTIL` = the planned end, in UTC, e.g. `2026-12-20T13:15:00Z`
  - `MAINTENANCE_BYPASS_TOKEN` = the token from 1.5
  - Keep `MONGODB_URI` for now (the old deployment needs it for rollback).
- Note the current production deployment's URL (Vercel → Deployments → Current). It is your
  rollback.
- In a terminal, open a checkout of `main` (the Mongo code), e.g.
  `git worktree add ../cm-main origin/main`, with `pnpm install` done, `.env.prod.local` copied in,
  and Docker running.

### 3.2 T+0: maintenance on
1. Vercel → Environment Variables → Production: add `MAINTENANCE_MODE` = `1`.
2. Deployments → current production → **Redeploy**. Takes a few minutes.
3. Check:
   ```
   curl -I https://<domain>/                                    # 503, Retry-After
   curl -s https://<domain>/api/health                          # {"code":"MAINTENANCE",...}
   curl -sI -H "x-maintenance-bypass: <token>" https://<domain>/  # 200
   ```
4. **Wait 5 minutes** after it is live: a function already running (a cron can run for 300 s) can
   still finish a write to Mongo. Vercel → Logs: no `/api/` requests other than 503s.

### 3.3 T+10: final Mongo backup, then freeze Mongo
From the `main` checkout:
```
pnpm prod db:backup cutover-final
```
This writes an EJSON file into `backups/`. Keep it somewhere durable: the free Atlas tier has no
backups of its own.

Then make Mongo read-only, so nothing can write to it by accident: Atlas → Database Access → edit
the app's user → role `Only read any database`.

### 3.4 T+15: copy and verify
Back on the `feat/postgres` checkout, with `.env.prod.local` pointing at the Neon `main` branch's
**direct** string:
```
pnpm prod db:pg:copy
pnpm prod db:pg:verify
pnpm prod db:pg:verify-money
docker exec clinic-postgres psql "<direct url>" -c "SET statement_timeout = 0" -c "VACUUM ANALYZE"
```
**Go/no-go:** both verifies exit 0. The only exception is orphans of patients you accepted losing in
decision 1 (same counts as in the rehearsal).
If not: stop and roll back (section 5). Don't patch it live.

### 3.5 T+25: deploy the Postgres build, still in maintenance
Put `feat/postgres` on `main` (decision 5; it already contains `main`, so there is nothing to resolve.
If Git reports a conflict, something was merged to `main` since: stop and look). Vercel deploys it to production automatically, with
`MAINTENANCE_MODE=1` still set, so the public still sees the notice. Wait for the deployment to
be Ready.

### 3.6 T+30: smoke test through the bypass
Open `https://<domain>/?maintenance_bypass=<token>` once. This sets a cookie for this browser on
the main site and every clinic subdomain, for 6 hours. Then run appendix A. For the apps, either
sign in on a phone (the apps won't send the header, so they keep seeing 503 until you open), or
test their APIs with curl and the `x-maintenance-bypass` header.

**Go/no-go:** every item in appendix A passes, and Vercel → Logs shows no 500s from your clicks.

---

## 4. Open

### 4.1 T+45: maintenance off
1. Vercel → Environment Variables → Production: delete `MAINTENANCE_MODE` (also
   `MAINTENANCE_UNTIL`; keep the bypass token or delete it).
2. Redeploy the current (Postgres) production deployment.
3. `curl -I https://<domain>/` is `200`. Sign in from a private window, without the bypass cookie.

### 4.2 First hour: watch
- **Sentry:** new issues since the deploy.
- **Vercel → Logs:** filter on 500, and on `statement timeout` / `57014` (a query hit the new 30 s
  limit; note which route).
- **Neon → Monitoring:** connections (pooled) and CPU.
- **Phones:** sign in to eMCR and eMedRoute with real accounts. Sessions survive the move (same
  ids, same signing secret, refresh tokens copied), so a user being signed out is a bug.

### 4.3 Things that happened during the window
- **Crons** answered 503 and were skipped. The ones scheduled in a 12:15–13:15 UTC window
  (queue optimization, waitlist, no-show handling, lab notifications, smart assignment, webhook
  deliveries) all re-scan on their next run. If the window ran into a daily one (check
  `vercel.json`), run it by hand:
  `curl -H "Authorization: Bearer <CRON_SECRET>" https://<domain>/api/cron/<name>`.
- **PayMongo:** in the PayMongo dashboard, list payments made during the window. For each, check
  that the invoice, subscription or voucher shows as paid. If one doesn't, resend the event from
  the dashboard's webhook page.
- **Twilio:** inbound SMS replies (appointment confirmations) and delivery receipts sent during
  the window were refused. Twilio → Monitor → Errors (11200) lists them. Confirm those appointments
  by hand if any.
- **Partner lab results** (SLIMMLAB webhook): ask the partner to resend anything sent in the window.

---

## 5. Rollback

**Before 4.1 (not yet open): free and complete.**
1. Vercel → Deployments → the Mongo deployment you noted in 3.1 → **Instant Rollback**. That build
   has maintenance off, and Mongo has every write up to T+0.
2. Atlas: give the app user `readWrite` back (undo 3.3).
3. Revert the merge on `main` (`git revert -m 1 <merge commit>`), so the next deploy isn't Postgres.
4. Tell the clinics it's back. Fix what failed, rehearse again, pick a new date.

**After 4.1 (open):** clinics are writing to Postgres. Going back to Mongo would lose those writes,
and there is no reverse copy. Fix forward:
- A broken route: hotfix and deploy. Maintenance mode can go back on (set the variable, redeploy)
  while you do it.
- Bad data: Neon point-in-time restore to a new branch, then copy back the rows you need.

---

## 6. After the cutover
- [ ] Two weeks of Mongo read-only, then pause or delete the Atlas cluster and remove
      `MONGODB_URI` from Vercel.
- [ ] Delete the Mongo code: `models/*`, `lib/mongodb.ts`, `scripts/pg-migrate`, the Mongo-only
      scripts (list in PROGRESS.md "Still on Mongo"), the `mongo` docker service, and the
      `mongoose` dependency.
- [ ] Privacy page (`app/(public)/privacy/page.tsx`): replace "MongoDB Atlas" with "Neon".
- [ ] Backups: Neon point-in-time restore, plus a nightly `pg_dump` (`pnpm db:backup`).
- [ ] Rewrite the Atlas incident runbooks in `docs/knowledge-resources` for Neon.
- [ ] `docs/LOCAL_DEV_DATABASE.md`: `pnpm db:local:refresh` now copies from Neon.
- [ ] Remove `MAINTENANCE_BYPASS_TOKEN` from Vercel when no window is planned.

---

## Appendix A: smoke test (about 15 minutes)
Use a real clinic and staff account. Every write here is real, so use a test patient and delete
or void it afterwards.

**Staff web app**
- [ ] Sign in (with 2FA if the account has it). The dashboard loads with today's numbers.
- [ ] Patients: search an existing patient by name; open the record (visits, Rx, labs, files show).
- [ ] Create a test patient. Book an appointment for them; it appears on the calendar.
- [ ] Queue: check them in; they show on the queue board.
- [ ] Visit: start one, record vitals, save. Write a prescription and print it (the seal QR verifies).
- [ ] Lab: order a test on the visit.
- [ ] Billing: create an invoice for the visit, record a cash payment, print the receipt.
- [ ] Reports: open the income report for this month; the totals look like last week's.
- [ ] Inventory: the medicines list loads with stock.
- [ ] Settings → Audit log: your actions above are listed.

**Platform console**
- [ ] Sign in; the clinics list and subscriptions load; open one clinic.

**Public**
- [ ] A clinic website's booking page loads (book only if you will cancel it).
- [ ] `/verify/<serial>` from an old printed prescription or receipt shows it as genuine (seals
      hash the copied data, so this proves the copy kept every sealed field).

**Apps** (after opening, if not tested through the bypass)
- [ ] eMCR: sign in, see records, open a prescription.
- [ ] eMedRoute: sign in with SMS code; clinics and visits load.

## Appendix B: maintenance mode reference
Implemented in `lib/maintenance.ts`, checked first in `proxy.ts`. Settings are per deployment, so
change them, then redeploy.

| Variable | Effect |
|---|---|
| `MAINTENANCE_MODE` | `1`/`true`/`on`: every request answers 503. |
| `MAINTENANCE_UNTIL` | ISO time. Shown on the page in Philippine time; `Retry-After` counts down to it (1 min to 1 h). |
| `MAINTENANCE_MESSAGE` | Replaces the page's first sentence. |
| `MAINTENANCE_BYPASS_TOKEN` | 24+ characters. `?maintenance_bypass=<token>` sets a 6-hour cookie on the root domain; the header `x-maintenance-bypass: <token>` works for curl. |

What answers what while it is on: page loads get a self-contained HTML notice that refreshes every
minute. APIs, server actions, client navigations, crons and webhooks get JSON
`{ "success": false, "code": "MAINTENANCE", "until": … }`. Both are 503 with `Retry-After` and
`Cache-Control: no-store`. The eMCR app shows its maintenance message on 503. eMedRoute shows its
generic server error. Neither signs the user out.
