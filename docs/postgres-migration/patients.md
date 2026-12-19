# Patients domain notes

## Patient → `patients`, `patient_tenants`, `patient_guardians`, `patient_pre_existing_conditions`, `patient_attachments`

**Structure:**
- `tenantIds[]` becomes the join table `patient_tenants (patient_id, tenant_id)` with a composite PK and an index on `tenant_id`. It also has a `position` column, because code reads `tenantIds[0]` as the record's home clinic (`otp-scope.ts`, `self-qr.ts`, `patients/me/family`, `lib/emcr/claim.ts`, `lib/patient-family.ts`, `lib/audit.ts`, `welcome-messages.ts`). Removing a clinic (`$pull: { tenantIds }` in `app/api/patients/[id]/route.ts` DELETE and in `lib/patient-erasure.ts`) becomes a row delete. The data layer must keep position 0 meaning "home clinic" when it deletes or adds rows.
- **The Patient schema has no single `tenantId` field.** `lib/api/tenant-session.ts` `patientTenantFilter(tenantId, extra)` returns `{ ...extra, tenantIds: <id> }`, which is a Mongo multikey match, and 107 call sites use it. In Postgres it becomes `EXISTS (select 1 from patient_tenants pt where pt.patient_id = patients.id and pt.tenant_id = $1)` (or a join), as a `patientInTenant(tenantId)` helper in `lib/data/patients.ts`. However, `lib/audit.ts` `recordPatientRefused` and `scripts/migrate-attachments-to-cloudinary.ts` still read `patient.tenantId` as a fallback. That suggests some old documents carry a stray single `tenantId` (see Data copy).
- Mongo's tenant-scoped compound indexes (`{tenantIds, lastName, firstName}`, `{tenantIds, email}`, `dateOfBirth`, `createdAt`, `patientCode`, `identifiers.*`, `segmentFlags.*`) can't span a join table. Tenant scoping goes through `patient_tenants_tenant_idx`, and each second key gets its own index on `patients`. Not carried over:
  - `{tenantIds, sex}` and `{tenantIds, active}`, because a single-column index on a 2–3 value column doesn't help.
  - `{tenantIds, patientCode}`, because the global unique index on `patient_code` already covers it.

  If tenant-scoped list queries turn out slow, denormalize the sort keys into `patient_tenants` or partition by tenant.
- **Flattened** (queried or indexed):
  - `address.*` becomes `address_street/city/state/zip_code`. City and state are regex-filtered in `app/api/patients`, the broadcast route and the demographics report.
  - `contacts.*` becomes `contacts_phone/email/address`. `contacts.phone` is part of the phone sign-in lookup.
  - `identifiers.philHealth` and `identifiers.govId` become `identifiers_phil_health` and `identifiers_gov_id`.
  - `segmentFlags.*` becomes `segment_*` booleans. They are filtered via `` `segmentFlags.${flag}` ``, and each has a partial index `WHERE flag` (only true rows are ever filtered).
- **jsonb** (read whole):
  - `emergencyContact`
  - `identifiers.other` (Map → `Record<string,string>`)
  - `allergies`: an array of `string | {substance, reaction, severity}`. This is the "string or object" field, and it stays mixed in jsonb.
  - `immunizations`
  - `socialHistory`
  - `familyHistory` (Map)
  - `discountEligibility`
  - `revokedSessions` (`{jti, exp}`, with `exp` as an ISO string, same as `users`)

  The broadcast route filters `identifiers.other` with `$exists/$ne null`. That becomes `identifiers_other is not null`.
- **Child tables:**
  - `guardians[]` becomes `patient_guardians`. It is filtered on `guardians.patient` (`app/api/patients/[id]/guardians`, `lib/patient-family.ts`), `$pull`-ed with a match (`patient-erasure.ts`, `patient-family.ts`), `$push`-ed (`lib/emcr/claim.ts`), and `$elemMatch`-ed (`scripts/migrate-contact-family-links.ts`). The `patient` field is renamed to `guardian_patient_id` (FK→patients). The subdocs had `_id: false`, so the copy generates new ids. No position column, because order isn't used.
  - `preExistingConditions[]` becomes `patient_pre_existing_conditions` (with `position`; the subdoc `_id` is kept). It is filtered by `'preExistingConditions.condition': regex` in `lib/automations/broadcast-messaging.ts`.
  - `attachments[]` becomes `patient_attachments` (with `position`). The row id is the subdoc `_id`, which is used as `fileId` in `/api/patients/[id]/files/[fileId]`. Code `$push`-es and `$pull`-s by match, filters on `attachments.tenantId`, and totals `attachments.size` (`lib/storage-tracking.ts`).
- `tags` becomes `text[]` with a GIN index (Mongo had `{tags: 1}` multikey). `readNotificationIds` becomes `text[]`. The `$addToSet` + `$slice: -MAX_READ_IDS` on notification read becomes array SQL or read-modify-write in the data layer.
- `accountId` is a grouping id: one of the person's patient ids, shared by all their linked records (`app/api/patients/me/_lib/linked-records.ts`). It is deliberately **not** a FK, because the patient whose id was used can be deleted while the group lives on.
- `dateOfBirth` stays `timestamptz`, not `date`. Mongo stored instants, often local midnight as UTC (e.g. `…T16:00:00Z`), so casting to `date` in the copy could shift a day. Revisit after the copy by checking the time-of-day distribution.
- `patientCode` gets a global unique index `WHERE patient_code is not null`, which is the Mongo partial index on `$type: 'string'`.

**Behavior to port:**
- The `fullName` virtual is `[firstName, middleName, lastName, suffix].filter(Boolean).join(' ')`. `toJSON`/`toObject` included virtuals, so API responses expect `fullName`: add it in the data-layer mapper, or use a generated column if SQL needs it.
- Webhook hooks (`lib/webhook-model-hooks.ts` `attachPatientWebhookHooks`): `patient.created` fires after the first save only. Call `onPatientCreated(row)` from `createPatient` in `lib/data/patients.ts` after the insert, not on update.
- These fields were `select: false`: `profileImage`, `password`, `otp`, `revokedSessions`, `loginQrTokenHash`, `loginQrTokenExpiry`, `loginQrTenantId`, `passwordTenantId`. Use an explicit default column list without them.
  - `profileImage` is a ≤300 KB data URI and must stay out of list queries.
  - Routes also project out `attachments.url` and `readNotificationIds`.
- trim on most strings. lowercase on `email` and `contacts.email`. The `email` regex `^\S+@\S+\.\S+$` and the `guardians.relationship` maxlength 50 are app-side validation.
- `patientCode` comes from the global sequence (`lib/patient-schema` `nextPatientCode`, the Counter model).
- Mongoose defaults that apply on read are now column defaults: `socialHistory.*` defaults to `'unknown'` (inside jsonb: fill it in the mapper), `medicalHistory` to `''`, and `otpAttempts`/`sessionVersion` to 0.

**Data copy:**
- **Stray single `tenantId`:** check prod with `db.patients.countDocuments({ tenantId: { $exists: true } })`. Where `tenantIds` is empty or missing and `tenantId` is set, the copy should write that as `patient_tenants` position 0. Patients with no clinic at all should be listed; per `migrate-contact-family-links.ts` "noClinic", eMCR-only records exist.
- `tenantIds` may contain duplicates, which the composite PK would reject. Dedupe and keep the first position.
- `allergies` entries can be strings or objects (and possibly malformed objects), and they go into jsonb as-is. `familyHistory` and `identifiers.other` are Maps and copy as plain objects.
- `guardians.patient` and `emcr dependents.patientId` may point to deleted patients, which breaks the FK. Report them and drop them.
- Attachments: `url` may still be an inline `data:` URI if `scripts/migrate-attachments-to-cloudinary.ts` hasn't run (Cloudinary isn't set up yet). These rows can be large.
- `attachments.tenantId` is missing on rows that `scripts/migrate-patient-attachment-tenants.ts` hasn't fixed; the column is nullable for that reason.
- **NOT NULL candidates:**
  - `address_street/city/state/zip_code`: required in Mongoose, but public booking and self-registration records may hold empty strings or nothing.
  - `first_name`, `last_name`, `date_of_birth`, `sex` and `phone` are set NOT NULL. The copy must report any rejects, e.g. records created via `updateOne` upserts or old imports.
- `segmentFlags.*` is missing on old docs. The copy coalesces it to false, and the `tags`/`readNotificationIds` arrays to `{}`.
- Fields not in the schema but read by code: `tenantId` (above), plus `nationalId` and `philHealth` at the top level (`app/api/patients/export/route.ts` field list). Check prod for stray values.

## Attachment (models/Attachment.ts) → no table of its own

- `AttachmentSchema` is only used embedded: in Patient (`patient_attachments` here), and in Visit, LabResult, Procedure and Imaging (other domains; they should copy the `patient_attachments` column set). The standalone `Attachment` model is registered and exported from `models/index.ts`, but no code reads or writes an `attachments` collection. Check prod for one before dropping it.
- `gridFsId` is legacy. No GridFS bucket is used; files are inline data URIs or storage URLs. Code only projects the field out (`patients/me/_lib/lab-result-fields.ts`, `visit-fields.ts`). It is kept as a nullable `grid_fs_id` for the copy. Drop it once prod shows no values.

## PatientNote → `patient_notes`

**Structure:**
- `author.*` is flattened to `author_user_id/name/role`, because `author.userId` is indexed and filtered (own private notes).
- `attachments[]` (`{url, name, type, uploadedAt}`) is jsonb. It is never queried.
- `patient` is renamed to `patient_id`.

**Behavior to port:** trim on `content`.

**Data copy:**
- `tenant_id` is nullable (optional in Mongoose) and is a NOT NULL candidate. Older notes may have none; they could be backfilled from the patient's home clinic.
- `author.userId` may reference deleted users, which breaks the FK. `priority` is nullable with default `'normal'`.

## PatientMessage → `patient_messages`

**Structure:**
- `sender` (`{kind, userId?, name?, role?}`) is jsonb and NOT NULL, because `sender.kind` was required. It is never queried.
- TTL is 365 days on `created_at` (a comment in the schema). The cleanup cron runs `delete from patient_messages where created_at < now() - interval '365 days'`.

**Behavior to port:** maxlength checks (title 200, message 2000, sender.name 200, sender.role 50) are app-side.

## EmcrAccount → `emcr_accounts`, `emcr_account_dependents`

**Structure:**
- `activation.*` is flattened to `activation_plan/activated_at/expires_at/reminders_sent`:
  - `activation.expiresAt` is indexed and range-queried (`lib/automations/emcr-renewal.ts`, `lib/emcr/vouchers.ts`).
  - `remindersSent` is `$addToSet`/`$ne`-matched, and becomes `text[]`.
- `dependents[]` becomes `emcr_account_dependents` (with `position`). Code filters on `dependents.patientId` (`lib/emcr/account.ts`, `app-invite` route), `$pull`-s and `$push`-es by match, and `$elemMatch`-es in the family-links script.
- `activationHistory[]` is jsonb (NOT NULL, default `[]`). It is append-only and read whole by the platform console. Note that `lib/emcr/activation.ts` builds it in an aggregation-pipeline update with `$concatArrays`; port that as `activation_history || $1::jsonb`. If commission reports ever need totals by `tenantId`/`batchId`, move it to a child table.
- Unique partial indexes on `phone`, `self_patient_id` and `login_id` (`WHERE … is not null`) match the Mongo partial indexes.

**Behavior to port:**
- These fields were `select: false`: `otp` and `password`.
- lowercase and trim on `loginId`; trim on `phone`.
- Account merge (`lib/emcr/account.ts` ~l.199–213) `$push`-es the other account's `activationHistory` and moves its dependents. That needs a transaction.

**Data copy:**
- `selfPatientId` and `dependents.patientId` may point to deleted patients. `phone` stays nullable.
- `activationHistory` dates go to ISO strings inside jsonb.
- Missing `otpAttempts`/`sessionVersion` become 0.

## EmcrInvite → `emcr_invites`, `emcr_invite_dependents`

**Structure:**
- `dependentIds[]` becomes the join table `emcr_invite_dependents (invite_id, patient_id)`, with an index on `patient_id`.
- `issuedBy` becomes `issued_by_id` and `usedByAccount` becomes `used_by_account_id`.

**Behavior to port:** trim on `relationship` and `phone`. Only the code hash is stored (`lib/emcr/invite.ts`).

## EmcrAccessRequest → `emcr_access_requests`

**Structure:**
- Columns are 1:1 with the model.
- `dateOfBirth` is timestamptz, for the same reason as Patient.
- An index on `patient_id` was added, for the FK.

**Behavior to port:** trim on most fields; lowercase on `contactEmail`.

## HealthSummaryShareLink → `health_summary_share_links`

**Structure:**
- The TS key `tid` is kept, but the column is named `tenant_id`.
- `patient`, `sharedBy` and `account` become `patient_id`, `shared_by_id` (FK→patients) and `account_id` (FK→emcr_accounts).
- Sparse indexes on `sharedBy` and `account` become partial indexes.

**Behavior to port:** trim and maxlength 80 on `label`.

## MobileDevice → `mobile_devices`

**Structure:**
- `pushPrefs` is jsonb (`Partial<Record<PushCategory, boolean>>`), read whole.
- `(patient_id, device_id)` is unique NULLS NOT DISTINCT. Mongo indexed a null `patientId` as a value on user-owned rows, and the rep devices route relies on that (it deletes other users' rows for the deviceId first).
- `(user_id, device_id)` is unique `WHERE user_id is not null`.

**Behavior to port:** The pre-validate hook required exactly one of `patientId`/`userId`. That is now the check constraint `mobile_devices_single_owner_chk` (`num_nonnulls = 1`); also check it in the data layer for a clean error.

**Data copy:** Rows with both or neither of `patientId`/`userId` would be rejected by the check, so report them. Duplicate `(null, deviceId)` rows would also be rejected.

## VoucherBatch → `voucher_batches`; ActivationCode → `activation_codes`

**Structure:**
- `faceValue`, `wholesalePrice` and `amountReceived` are `numeric(12,2)`.
- `quantity` and `days` are integers.
- `receivedBy` and `createdBy` are platform admin emails (text), not FKs.
- `activation_codes.batch_id` is FK→voucher_batches and `redeemed_by_id` is FK→emcr_accounts.

**Behavior to port:**
- `min` validators (`quantity` ≥1, `days` ≥1, `faceValue`/`wholesalePrice` ≥0) are app-side; they could become checks later.
- `codeEncrypted` was `select: false`.
- trim on `clinicName`, `paymentRef`, `voidReason` and `notes`.
- `batchNumber` is generated in `lib/emcr/vouchers.ts`.

## WaitlistEntry → `waitlist_entries`

**Structure:**
- `doctor` becomes `doctor_id` (`// FK→doctors`) and `filledAppointmentId` stays as `// FK→appointments`.
- The partial unique `uniq_waiting_patient` becomes `waitlist_entries_waiting_patient_uq` `WHERE status = 'waiting'`.
- An index on `patient_id` was added, for the FK.

**Behavior to port:** trim on `preferredTime`.

## Survey → `surveys`

**Structure:**
- The table holds `ISurveyResponse` rows, one per visit (`visit_id` unique, `// FK→visits`).
- Ratings are integers.

**Behavior to port:** ratings are 1–5 (`min`/`max`) and `comments` maxlength is 2000, both app-side.

**Data copy:**
- `tenant_id` is nullable (optional in Mongoose) and is a NOT NULL candidate; backfill it from the visit.
- If any rating was stored as a non-integer, the integer column would reject it, so check prod.
