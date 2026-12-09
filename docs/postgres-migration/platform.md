# Platform / auth domain notes

Schema: `lib/db/schema/platform.ts`.

## TTL cleanup cron (all TTL tables, messaging + platform)

Mongo TTL indexes are dropped. One cron job, for example hourly, should run:

| Table | Column | Delete when | Mongo TTL |
|---|---|---|---|
| `notifications` | `expires_at` | `expires_at < now()` (null = keep) | `expireAfterSeconds: 0` |
| `sms_messages` | `created_at` | `created_at < now() - interval '60 days'` | 60 d |
| `platform_nonces` | `expires_at` | `expires_at < now()` | 0 |
| `idempotency_keys` | `expires_at` | `expires_at < now()` | 0 |
| `refresh_tokens` | `expires_at` | `expires_at < now()` | 0 |
| `otp_challenges` | `expires_at` | `expires_at < now()` | 0 |
| `webhook_deliveries` | `created_at` | `created_at < now() - interval '30 days'` | 30 d |

Notes:
- `audit_logs` has **no** TTL. Old entries are archived to Blob by `lib/audit-archive.ts`, which writes `audit_log_archives` and then deletes the rows. That job stays.
- Code that relies on expiry must also check expiry when it reads, in case the cron lags. Mongo lagged too, so this is mostly already true:
  - `platform_nonces`: a spent jti whose row was swept is safe, because the token itself has expired.
  - `otp_challenges` and `refresh_tokens`: compare `expires_at` on read.
- Only `notifications.expires_at` is partly null. The other `expires_at` columns are NOT NULL.
- None of these TTL columns has an index, because Mongo's only index on them was the TTL index, which is dropped. Batch deletes will seq-scan. Add `(expires_at)` / `(created_at)` indexes if the tables grow. `sms_messages` and `webhook_deliveries` are the likely candidates.

## PlatformSetting → `platform_settings`

**Structure:**
- `key` has a unique index and a check against `PLATFORM_SETTING_KEYS`.
- `data` is jsonb NOT NULL DEFAULT `{}`, matching `minimize: false` and `default: {}`.
- `secrets` is nullable jsonb.

**Behavior to port:**
- `secrets` was `select: false`. The data layer must leave it out unless asked, like `users.password`. Its values are already encrypted (`lib/encryption.ts`).

**Data copy:**
- Mixed values copy straight to jsonb. Check for Dates or ObjectIds inside `data`.

## PlatformNonce → `platform_nonces`

**Structure:**
- `jti` is unique. Consuming a token is the insert itself: port it as an `INSERT` that treats a unique violation (23505) as "already used".
- There are no timestamps. TTL is on `expires_at`.

## IdempotencyKey → `idempotency_keys`

**Structure:**
- `(user_id, scope, key)` is unique. Claiming a key is an insert, as above.
- `response` is jsonb.
- `created_at` is a plain column defaulting to now, with no `updated_at`.
- `user_id` has **no FK**: Mongo had no `ref`, and the rows expire.

**Behavior to port:**
- `lib/idempotency.ts` updates `pending → done` with `statusCode` and `response`.

**Data copy:**
- `created_at` is a **NOT NULL candidate**.
- These rows expire, so copying them is optional. Skipping them is simplest.

## RefreshToken → `refresh_tokens`

**Structure:**
- `token_hash` is unique. `family` and `subject_id` are indexed.
- `subject_id` is polymorphic (`subject_type`: patient or user), so it has **no FK**.
- `scope_tenant_id` and `scope_account_id` had no `ref` and the rows expire, so they have **no FK** either.

**Behavior to port:**
- Rotation and family revocation. Do the mark-used plus insert-next step in one transaction, with `UPDATE … WHERE used_at IS NULL RETURNING`.

**Data copy:**
- These must be copied, or every mobile user is signed out.
- `session_version` is a **NOT NULL candidate**.

## OtpChallenge → `otp_challenges`

**Structure:**
- `(scope, phone_e164)` is unique. A new request replaces the old one: `ON CONFLICT … DO UPDATE`.
- The partial `patient_id` index is kept.
- `patient_id` and `tenant_id` have **no FK**. That was deliberate in Mongo: the row expires, so patient erasure has nothing to follow.

**Behavior to port:**
- `codeHash` was `select: false`.
- `attempts` is raised atomically (`UPDATE … SET attempts = attempts + 1 … RETURNING`).

**Data copy:**
- These rows are short-lived, so copying them is optional.
- `attempts` is a **NOT NULL candidate**.

## AuditLog → `audit_logs`

**Structure:**
- High volume. The 5 declared indexes are carried over exactly, in the same column order and direction, and **no** extra FK indexes are added.
- `changes[]` is jsonb (`AuditChange[]`), because it is read whole (`lib/audit-log-query.ts`) and never filtered. Each change's `oldValue` and `newValue` are Mixed.
- `metadata` is jsonb. `lib/audit.ts:300` filters on `metadata.permission`, which becomes `metadata->>'permission' = $1`. There is no index, the same as Mongo.
- There are no `created_at` / `updated_at` columns. `timestamp` is the event time and defaults to now.
- `user_id`, `data_subject` and `resource_id` have **no FK** on purpose:
  - Users and patients are hard-deleted, and the trail must outlive them. Patient erasure keeps `AuditLog.dataSubject` on purpose (DPA record of processing).
  - `resource_id` is polymorphic by `resource`.
- `tenant_id` is nullable, for platform entries.

**Data copy:**
- Entries from before Oct 2026 also carry `createdAt` and `updatedAt`. Drop them. Use `timestamp`, falling back to `createdAt` if a doc somehow lacks `timestamp`.
- `action` and `resource` enums: old entries may hold values that have since been removed from the enum. The copy step should report rows that fail the check, which is likelier here than elsewhere because of the volume.
- `changes[].oldValue` and `newValue` may hold ObjectIds, Dates or Decimal128. Use canonical-ish JSON: hex strings and ISO dates. Keep the same encoding as the archive files so the two match.
- Volume: copy in batches by `timestamp`. Consider running the archive job before cutover so fewer rows need copying.
- `is_sensitive` is a **NOT NULL candidate**.

## AuditLogArchive → `audit_log_archives`

**Structure:**
- Simple columns, `created_at` only.
- The `(tenant_id, month DESC)` index is kept.
- `bytes` and `entries` are integer. Monthly gzipped files are well under 2 GB.

## BackupRecord → `backup_records`

**Structure:**
- `data` is jsonb NOT NULL, holding the whole backup payload (collection name → documents), so it is TOASTed. `collections` is `text[]`. `counts` is jsonb.
- The data layer must **never** select `data` in list queries. Mongo list pages used `.select('-data')`, and that has to stay an explicit column list.

**Behavior to port:**
- `label` has `trim` and `maxlength` 200.

**Data copy:**
- `data` holds Extended-JSON-ish documents (ObjectIds, Dates). Restore code (`app/api/backups`) must read the same format it writes. Decide whether to keep `$oid` / `$date` wrappers or plain strings. **Open question.**
- Large backups may be slow to copy, since jsonb has a 255 MB limit per value and Mongo was capped at 16 MB.
- `status`, `total_documents`, `size_bytes` and `version` are **NOT NULL candidates**.
- `created_by` and `restored_by` FK `users`. Backups made by later-deleted users fail the FK. See the hard-delete question in `messaging.md`; `SET NULL` on `restored_by` is likely the right call.

## WebhookEndpoint → `webhook_endpoints`

**Structure:**
- `events` is `text[]` NOT NULL DEFAULT `{}`. A check `events <@ WEBHOOK_EVENTS` replaces the Mongoose array enum.
- The multikey `{tenantId, enabled, events}` becomes `(tenant_id, enabled)`. `lib/webhook-events.ts` `exists({tenantId, enabled: true, events: event})` becomes `… AND $event = any(events)` over a clinic's handful of endpoints. Add a GIN index on `events` only if that changes.

**Behavior to port:**
- `secretEnc` was `select: false`.
- `url` has `maxlength` 2048. `description` has `trim` and `maxlength` 200.
- Auto-disable at `DISABLE_AFTER_FAILURES` is in `lib/webhooks.ts`.

**Data copy:**
- `enabled` and `consecutive_failures` are **NOT NULL candidates**.

## WebhookDelivery → `webhook_deliveries`

**Structure:**
- `endpoint_id` FKs `webhook_endpoints` with **ON DELETE CASCADE**. **Open question:** Mongo kept a deleted endpoint's deliveries until the 30-day TTL, after marking pending ones failed (`app/api/developer/webhooks/[id]` DELETE). With cascade they are deleted at once. The alternatives are a no-action FK plus a soft-delete of endpoints, or dropping the FK.
- `body` stays `text`, not jsonb: it holds the exact signed bytes, and jsonb would reorder keys.
- TTL is 30 days on `created_at`.

**Behavior to port:**
- `error` has `maxlength` 500.

**Data copy:**
- Deliveries whose endpoint has already been deleted (orphans within the last 30 days) fail the FK. Skip them.
- `status` and `attempts` are **NOT NULL candidates**.

## Copy encoding

Decided for the Phase 2 copy (`scripts/pg-migrate/transforms/platform.ts`):
- Every jsonb column in this domain is written with the `json()` helper: ObjectId → 24-hex string, Date → ISO-8601 string, Decimal128 → number, Map → object. That covers `audit_logs.changes`/`metadata`, `backup_records.data`/`counts`, `platform_settings.data`/`secrets` and `idempotency_keys.response`.
- **This is not the encoding of the audit archive files.** `lib/audit-archive.ts` writes canonical Extended JSON (`{"$oid": …}`, `{"$date": …}`). Rows copied into `audit_logs` use plain strings. Archive code ported to Postgres must either accept both forms or convert on write.
- `backup_records.data` answers the open question above: plain strings, not `$oid`/`$date` wrappers. Restore code must turn hex ids and ISO dates back into real types. There are no backup records in the current data.
- `platform_settings.data = {}` stays `{}` (`minimize: false`). Other empty objects or arrays (`changes: []`) become NULL.
- `audit_logs`: legacy `createdAt`/`updatedAt` and the undeclared `archived`/`archivedAt` flags are dropped. The flags were set by the data-retention job before Oct 2026 (9,081 local docs). `user_role` sometimes holds a stringified role object, and it is copied as is.
- Expired `platform_nonces`, `idempotency_keys` and `otp_challenges` rows are skipped through the transform's `skip()`. copy.ts reports them and verify.ts subtracts them. `refresh_tokens` are always copied.
