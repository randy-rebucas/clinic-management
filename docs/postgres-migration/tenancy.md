# Tenancy domain notes

## Tenant → `tenants`, `tenant_payments`

**Structure:**
- `address`, `settings` and `billingProfile` are jsonb, because they are read whole.
  - `settings.timezone` is read in 4 places, but never filtered on.
- `referral.*` and `subscription.*` are flattened into prefixed columns, because they are indexed and queried. `subscription.sponsor` becomes `sponsor_*` columns, all null when there is no sponsor.
- `subscription.paymentHistory[]` becomes `tenant_payments`, ordered by `position`. Code filters on `paymentHistory.orderId`, `.status`, `.transactionId` and `.paidAt`.

**Behavior to port:**
- The pre-save hook rejects reserved subdomains (www, api, admin, app, mail, ftp, localhost, staging, dev, test, demo). Move it into `lib/data/tenancy.ts` `createTenant` / `updateTenant`.
- trim and lowercase on `name`, `subdomain`, `locationCode` and `email` (app-side).
- `minlength` and `maxlength` on `subdomain` (2–63) and `name` (≥2) are app-side validation.

**Data copy:**
- Code also reads `subscription.paymentId`, `subscription.lastPaymentId`, `subscription.seats` and `paymentHistory.paymentId`. None of these is in the schema, so Mongoose strict mode would drop them. Check prod for stray values before deciding whether to add columns.
- The `locationCode` format check could reject legacy rows. The copy step should list any rejects.
- `trialWarningsSent` goes to an int[] column.

## User → `users`, `user_permissions`

**Structure:**
- `role` is renamed to `role_id`, and each `*Profile` becomes `*_profile_id`. API responses that used the populated `role` object get it through a join in the data layer.
- `permissions[]` becomes the join table `user_permissions`.
- `revokedSessions` is jsonb. Each entry is `{ jti, exp }` with `exp` as an ISO string. It is pruned on write in `lib/auth`.
- `tenant_id` is nullable, for platform users. `(tenant_id, email)` is a unique constraint with NULLS NOT DISTINCT, so only one tenant-less user can have a given email (same as the Mongo index).
- The new check constraint `users_single_profile_chk` enforces at most one profile, which the pre-save hook already required.

**Behavior to port:**
- These fields were `select: false`: `password`, `totpSecret`, `totpPendingSecret`, `totpLastUsedStep`, `inviteTokenHash`, `inviteExpiresAt`, `tempPassword`. The data layer must use an explicit column list that leaves them out by default, plus a `withSecrets` variant for auth.
- Role consistency from the pre-save hook: a profile must match the role name (admin, doctor, nurse, receptionist, accountant, medical-representative, medical-technologist). Port it as a check in `lib/data/users.ts` before insert/update. The hook only logged warnings for a missing profile.
- trim and lowercase on `email`; `name` must be at least 2 characters.
- Password hashing: per the inventory, this happens in staff-profile post-save hooks and `lib/auth`, not here. Confirm when porting.

**Data copy:**
- Legacy users may have more than one profile set, which the new check constraint rejects. The copy step should report them.

## Role → `roles`, `role_permissions`

**Structure:**
- `permissions[]` becomes the join table `role_permissions` (both columns FK'd, cascade). Code `$addToSet`s / `$pull`s it in `app/api/permissions`.
- `defaultPermissions` is jsonb: it is only the seed template for a new clinic (`lib/roles.ts`), read whole in `lib/permissions.ts`.
- `tenant_id` is nullable, for tenant-less system roles (`findTenantRole` falls back to them). `(tenant_id, name)` is unique with NULLS NOT DISTINCT, as the sparse Mongo index behaved (name is required, so every doc was indexed).
- `name` gets an enum check over the 7 role names.

**Behavior to port:**
- trim on `displayName`, `description`, `defaultPermissions.resource`; `level` min 0.
- `findTenantRole` / `tenantScope` in `models/staff-user-link.ts` (tenant role first, then the system role, never another tenant's).

**Data copy:**
- `defaultPermissions` subdocuments carry `_id`s; drop them on copy.
- `ensureStaffUser` asks for `staff` / `employee` roles, which the enum never allowed; none should exist. If any do, the check rejects them.

## Permission → `permissions`

**Structure:**
- `user` → `user_id` (FK users), `role` → `role_id` (FK roles). `actions` is `text[]` (default `{}`).
- The pre-validate hook (exactly one of user / role) is the check constraint `permissions_user_xor_role_chk`.
- `tenant_id` nullable (optional in the model).

**Behavior to port:**
- trim on `resource`.

**Data copy:**
- Legacy rows with both or neither of user/role break the check; report them.
- `user_id` / `role_id` pointing at deleted users/roles break the FK; report orphans.

## Membership → `memberships`, `membership_transactions`, `membership_referrals`

**Structure:**
- `transactions[]` becomes `membership_transactions`, ordered by `position`: it is `$push`-ed atomically with the `$inc` on points (`/api/memberships/[id]/points`) and `$unwind` + `$group`/`$sum`-ed by `createdAt` in `/api/memberships/insights`. `relatedEntity` is flattened into `related_entity_type` / `related_entity_id` (polymorphic, no FK). `performedBy` → `performed_by_id` (FK users).
- `referrals[]` becomes the join table `membership_referrals` (`$addToSet` in `/api/memberships`; `lib/patient-erasure.ts` pulls a patient out of it).
- `benefits` → `text[]`; `expiryRemindersSent` → `int[]` (nullable: Mongoose default was undefined).
- `patient` → `patient_id`, `referredBy` → `referred_by_id`: `// FK→patients`.
- `(tenant_id, patient_id)` unique NULLS NOT DISTINCT (matches the sparse Mongo index). `(tenant_id, membership_number)` is a partial unique index `WHERE membership_number IS NOT NULL` (Mongo's `$type: 'string'` filter); Postgres treats a null tenant as distinct there, unlike Mongo; all real memberships are tenant-scoped.
- `points` and totals are `integer` (the points API requires `z.number().int()`); `discount_percentage` is `numeric(5,2)`.

**Behavior to port:**
- pre-validate: generate `membershipNumber` `MEM-000001` via `nextSequence(tenant, 'membership')`, seeded from the max existing `MEM-\d+` (`maxCodeSeed`).
- pre-save: `discountPercentage` and `benefits` are always overwritten from `TIER[tier]` (`lib/memberships`).
- Validators: `points`, `totalPointsEarned`, `totalPointsRedeemed` ≥ 0; `discountPercentage` 0–100. Not checks yet; the redeem path guards `points >= amount` in its update filter, which must carry over as `WHERE points >= $n`.
- The `$inc` + `$push` must become one transaction (update memberships + insert membership_transactions).

**Data copy:**
- NOT NULL candidate: `membership_number` (required, but the partial index suggests some docs lack it).
- Transactions had no `_id`; generate ids and keep array order as `position`.
- `relatedEntity.id` may be a non-hex value in old docs; char(24) would reject it.
- Points that are not integers (if any old adjustments were fractional) break the integer columns.

## Settings → `settings`, `settings_display_ad_files`

**Structure:**
- Clinic info strings (`clinicName` … `ptr`) and the two prescription fields are plain columns, defaults carried over.
- `businessHours` and each section (`appointmentSettings`, `communicationSettings`, `billingSettings`, `queueSettings`, `generalSettings`, `integrationSettings`, `automationSettings`, `displaySettings`, `philhealthSettings`, `birSettings`) is one jsonb column with the full Mongoose default object as its default. None is filtered or sorted on; the settings route reads and `$set`s them whole (`generalSettings.timezone` is `$set` alone, which becomes `jsonb_set`).
- `repVisitSettings` (Mixed): `enabled` and `openToAllReps` are filtered on in `/api/medical-representatives/clinics`, so they are flattened to `rep_visit_enabled` / `rep_visit_open_to_all_reps` (NOT NULL, default false). The rest (`slotMinutes`, `maxAdvanceDays`, `windows`, `instructions`) stays in jsonb `rep_visit_settings`. The data layer must reassemble the object before `normalizeRepVisitSettings` and split it on save.
- `queueSettings.displayAdFiles[]` becomes `settings_display_ad_files`: the ad upload route `$push`es it, the settings route `$pull`s by `url`, and `lib/storage-tracking.ts` sums `bytes`. No position column (order is not used; `uploaded_at` orders it).
- `tenant_id` nullable (`getSettings()` without a tenant reads/creates a tenant-less row). Unique NULLS NOT DISTINCT keeps one row per tenant and only one tenant-less row.

**Behavior to port:**
- `lib/settings.ts` `getSettings` merges `getDefaultSettings()` over the row, creates the row on first read, and caches 60 s. jsonb defaults only apply on insert, so the shallow merge with defaults must stay in the data layer (old rows have partial sections).
- `repVisitSettings` is validated by `repVisitSettingsSchema` on save; `philhealthSettings.filingDays` 1–365, `birSettings.vatRate` 0–100, `serialStart` ≥ 1, `serialEnd` ≥ 0 are app-side.
- Enums inside jsonb (`queueSettings.displayNames`, `generalSettings.timeFormat`, `displaySettings.theme`, `birSettings.regime` / `professionalFeeVatClass`) are not checked by the database.

**Data copy:**
- Copy each section as-is (partial objects are fine; the app merges defaults). Strip `displayAdFiles` out of `queueSettings` into child rows.
- `rep_visit_enabled` / `rep_visit_open_to_all_reps`: copy the raw `repVisitSettings.enabled` / `.openToAllReps` (that is what the Mongo query matched), `false` when missing. Note that a raw object that fails `repVisitSettingsSchema` is treated as disabled by `normalizeRepVisitSettings` even if raw `enabled` is true; decide whether to copy the normalized value instead.
- `prescriptionPaperSize` values outside A5/A4 break the check.

## Specialization → `specializations`

**Structure:**
- Global table (no tenant_id). `name` unique; `active` and `(category, active)` indexed.
- The text index on `name` is dropped (`// search: pg_trgm on name`).

**Behavior to port:**
- trim on `name`, `description`, `category`.

**Data copy:**
- The unique index is case-sensitive, same as Mongo. Nothing else expected.

## Staff profiles → `doctors`, `doctor_internal_notes`, `nurses`, `receptionists`, `accountants`, `medical_technologists`, `admins`, `staff`

**Structure (all profiles):**
- `tenant_id` nullable (optional in every model). `(tenant_id, email)` unique NULLS NOT DISTINCT: Mongo's sparse unique indexed every doc (email is required), so tenant-less profiles shared one namespace.
- `schedule` and `availabilityOverrides` are jsonb (NOT NULL, default `[]`): `/api/doctors/[id]/schedule` replaces them whole, and availability is computed in JS (`/api/appointments/public`, `/api/patients/appointments`, roster). No `'schedule.x'` queries anywhere.
- `emergencyContact` and `performanceMetrics` are jsonb. `/api/doctors/[id]/performance` `$set`s the metrics sub-fields together; port as one jsonb write.
- `qualifications` → `text[]`. `hireDate` → timestamptz (stored as a Date; may be a calendar date in practice).
- `internalNotes` is jsonb (default `[]`) for nurses, receptionists, accountants, medical technologists and admins: nothing reads or writes them beyond excluding them from selects. Entries keep their subdocument `_id`.
- Doctors' `internalNotes` become the child table `doctor_internal_notes` (id = the note's `_id`, `position`, `created_by_id` FK users): `/api/doctors/[id]/notes` `$push`es notes, deletes by note id (or legacy index), and populates `createdBy` names.
- Doctors' `signature` is flattened to `signature_image` / `signature_updated_at`: the image is `select: false` and `/api/account/signature` `$set`s both dotted paths.
- `doctors.specialization_id` FKs `specializations` (same domain). Nurses' and med techs' `specialization` is free text.
- Doctors' `(tenant_id, license_number)` unique is a partial index `WHERE license_number IS NOT NULL` (Drizzle's index builder has no NULLS NOT DISTINCT, so a null tenant is distinct here, unlike Mongo; fine since license is required and profiles are tenant-scoped).
- Non-unique sparse indexes (employee_id, license_number, ptr) become plain indexes.

**Behavior to port:**
- Every profile's post-save hook calls `ensureStaffUser` (`models/staff-user-link.ts`): find a user already linked via `<x>_profile_id` in the same tenant scope; else link an existing same-tenant user with the same email; else create a user with the tenant's role (creating the standard role via `lib/standard-roles` if the clinic lacks it), an invite token or the admin-preset password (`$locals.initialPasswordHash` / `tempPasswordSealed`), status mirrored from the profile, and send the invite email in the background. Errors never block the profile save. In Postgres this belongs in `lib/data/staff.ts` create functions, after the profile insert (ideally in the same transaction, invite email after commit). The `$locals` flags become function options / return values (`accountCreated`).
- Staff (legacy) picks the role from `staffType`, else from `position` text (nurse / receptionist / accountant), else `staff`/`employee`.
- trim on all text fields, lowercase on `email`, email regex `^\S+@\S+\.\S+$`.
- Doctors: `signature.image` was `select: false`; schedule `dayOfWeek` 0–6, `averageRating` 0–5 (app-side).

**Data copy:**
- NOT NULL candidates: `phone` (required on doctors, nurses, receptionists, accountants, med techs, staff; not admins), `doctors.license_number`, `doctors.specialization_id`.
- Legacy doctors may carry a `specialization` string instead of `specializationId` (`/api/appointments/public` still selects `specialization`); map it to a `specializations` row or leave the FK null and report.
- `professionalFees` on doctors is read and pushed by `/api/doctors/[id]/fees` and excluded in selects, but it is not in the schema, so Mongoose strict mode drops it on save. Check prod for stray values before deciding on a `doctor_professional_fees` table (not created).
- Doctor notes deleted by index in old clients: once ported, only id-based deletion works.
- Duplicate `(tenant_id, email)` among tenant-less profiles, or emails differing only in case/whitespace from before lowercase/trim, break the unique constraints.
- Admin `status` uses `suspended`; the other profiles use `on-leave`. The checks differ accordingly.

## Room → `rooms`

**Structure:**
- `schedule` / `availabilityOverrides` jsonb (read whole); `equipment` / `amenities` → `text[]`.
- `tenant_id` nullable; `(tenant_id, name)` unique NULLS NOT DISTINCT (sparse index with a required name).

**Behavior to port:**
- trim on `name`, `roomNumber`, `building`, list entries; `capacity` ≥ 1.

**Data copy:**
- `floor` must be an integer; fractional or string floors break the column.

## ApiKey → `api_keys`

**Structure:**
- `tenant_id` NOT NULL (required). `key_id` unique. `scopes` is `text[]` with a check that every entry is in `API_SCOPES`. `createdBy` → `created_by_id` (FK users).

**Behavior to port:**
- `secretHash` was `select: false`: keep it out of default column lists; only the key lookup in the `/api/v1` auth needs it.
- trim and maxlength 100 on `name`.

**Data copy:**
- Nothing expected; scopes outside the list would break the check.
