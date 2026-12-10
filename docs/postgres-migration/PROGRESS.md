# Phase 3 progress (code port)

Each unit's queries live in `lib/data/<domain>.ts` and are covered by `pnpm test:int`.

## Done
- **Core:** `lib/db/*` (connection, ids, serializer, counters, tenant scope), `lib/data/tenants.ts` (lib/tenant.ts).
- **Staff auth** (`lib/data/users.ts`, `lib/data/audit.ts`):
  - `app/actions/auth.ts`: login, 2FA sign-in step, set password from an invite link.
  - `app/lib/dal.ts`: the staff session state (verifySessionToken, revokeUserSessions, revokeSessionToken, issueSessionToken), and getUser.
  - `app/api/auth/2fa/{totp.ts,setup,verify,disable}`.
  - `lib/audit.ts`: writes and recentlyLogged. `recentlyLogged` now takes a typed `AuditMatch`, with `metadata` matched by jsonb containment. Its one other caller, `app/api/reports/_lib/report-audit.ts`, is updated.
  - `lib/user-invite.ts`: the clinic lookup for the email.

### Behavior changes in the auth port
- **Sign-in role:** the session takes the user's role straight from the `roles` join. The Mongo fallbacks for a missing role (guessing it from the profile, then falling back to receptionist) are gone, because `users.role_id` is NOT NULL with a foreign key.
- **getUser():** returns id, name, email, tenantId, status, totpEnabled, lastLogin, createdAt, role and roleData. It no longer returns the whole user document. Its only caller is `components/Navigation.tsx` → Sidebar, which reads `name`, `role` and `_id`.
- **Audit ids:** an id that isn't 24-hex (userId, tenantId, resourceId, dataSubject) is stored as null. Mongo threw a CastError for these and lost the whole entry.
- **Inactive users:** the `isActive` check is gone. `users` has no such column and the Mongoose model had none; `status` alone decides.

- **Roles and permissions** (`lib/data/roles.ts`, no `server-only` because model hooks load it):
  - The per-request permission check (`app/lib/auth-helpers.ts` readGrantedPermissions). Checked against Mongo on the copied data: all 18 users get the same grants.
  - `lib/roles-page.ts` (/admin/roles), `lib/standard-roles.ts`, `app/api/roles/*` and `app/api/permissions/*`.
  - `lib/permissions.ts` is now pure role defaults. Its database functions (getUserPermissions, hasPermission, canAccess/canModify/canDelete) had no callers and were deleted.

### Behavior changes in the roles port
- `PUT /api/permissions/[id]` now clears the permission cache on success. Before, it only did so on the error path, so an edit took up to a minute to apply.
- `GET /api/roles` for a non-admin session: the database admin check no longer reads the role through Mongoose populate. It now joins users to roles, so the result is the same.
- `user_permissions.permission_id` has no ON DELETE CASCADE (`role_permissions` has one). `deleteTenantPermission` removes the link itself. Consider adding the cascade in the next migration.

- **Staff, accounts and own account:**
  - **Staff profiles** (`lib/data/staff.ts`): nurses, receptionists, accountants and med techs. Covers `app/api/staff` and `app/api/staff/[id]`.
  - **Login accounts** (`lib/data/users.ts` management section): `app/api/users` list and create, plus the role, status, sessions, invite, temp-password and insights routes; also `lib/account-status.ts`.
  - **Plan limit:** the account count in `lib/subscription-limits.ts`.
  - **Own account** (`lib/data/account.ts`): `lib/account.ts`, `app/api/account/profile` and `app/api/account/password`.
  - **Check on the copied data:** every clinic × every /admin/users filter, the plan counts and the staff list sizes match Mongo (78 checks).

### Behavior changes in the staff port
- **Account creation:** `POST /api/staff` creates the profile and its login account in one transaction, instead of a post-save hook followed by a 400 ms wait and a re-read. The account step runs in a savepoint, so a failure there still saves the profile without an account, as before. The invite email goes after commit.
- **Profile conflict:** when the email already belongs to an account with another profile, the profile is saved without an account. The account is not linked; the User pre-save hook refused the same case.
- **Duplicate emails:** they are detected by Postgres code 23505 instead of Mongo 11000.

- **Doctors** (`lib/data/doctors.ts`, `lib/data/specializations.ts`):
  - `app/api/doctors` (list, add) and `app/api/doctors/[id]` (read, change, remove), plus `notes`, `schedule`, `roster` and `app/api/v1/doctors`.
  - The doctor lookups in `overview`, `performance`, `productivity` and `_lib/doctor-stats.ts`. Their appointment, visit, prescription and invoice figures still come from Mongo.
  - The doctor's own signature (`app/api/account/signature`), document signers (`lib/doctor-signature.ts`), `lib/doctor-access.ts`, and the doctor counts in `lib/subscription-limits.ts`.
  - The specialty catalogue (`app/api/specializations/*`) and specialty resolution in the doctor form.
- **Account step shared:** `lib/data/profile-accounts.ts` (`ensureProfileAccount`) now creates or links the login for staff and doctors; admins will use it with onboarding.
- **Admin check** (`lib/data/admins.ts`): `app/api/user/is-admin`.
- **Helpers:** `lib/db/errors.ts` (`pgError`: SQLSTATE and constraint name through Drizzle's wrapper), `lib/db/search.ts` (ILIKE patterns with wildcards escaped).
- **Check on the copied data:** doctor lists, active counts, internal notes with authors, time off, signatures and every login's doctor link match Mongo (17 checks, 2 clinics).

### Behavior changes in the doctors port
- **Account creation:** `POST /api/doctors` creates the profile and the login (role "doctor") in one transaction, as staff do. Before, a Mongoose post-save hook did it.
- **Duplicates:** a duplicate email or licence is detected by constraint name (`doctors_tenant_email_uq`, `doctors_tenant_license_number_uq`). A specialty id that does not exist now gets a 400; Mongo stored the dangling id.
- **Removing a doctor-only login:** when other records still name the login (it wrote a note on another doctor, uploaded a file), the foreign keys forbid deleting it. The login is closed instead: it is unlinked, set inactive and signed out. The audit entry says "their sign-in account was closed".
- **`/api/doctors/[id]/fees` removed.** `professionalFees` was never in the Doctor schema, so Mongoose strict mode dropped every fee: GET always returned `[]` and POST stored nothing. No client called it (web, eMCR, eMedRoute, desktop). Professional fees live on invoices (`professionalFeeDoctor`).
- **Roster time off:** entries no longer carry `_id`. The copy drops subdocument ids from `availabilityOverrides`, and no client used them.
- **Productivity report:** doctors are listed by last then first name. Before, the order was Mongo's natural order.
- **Specialty list order:** Postgres sorts names by the database collation. Local en_US puts "Emergency Medicine" before "ENT"; Mongo compared bytes. Check Neon's collation at cutover if the order matters.
- **Specialty typed twice at once:** the second request reuses the first one's row (unique name, `ON CONFLICT DO NOTHING`) instead of failing.
- **Performance snapshot:** `performanceMetrics` is merged into the jsonb, so a stored `averageRating` survives, as with Mongo's dotted `$set`.

- **Clinic settings** (`lib/data/settings.ts`):
  - `lib/settings.ts` (getSettings, preloadSettings), `app/api/settings` (GET and PUT, with the version check), `lib/clinic-settings-page.ts`, `lib/clinic-timezone.ts`.
  - Queue display ads (`app/api/queue/display/ads`, the `settings_display_ad_files` child table) and their storage count in `lib/storage-tracking.ts`.
  - Rep visit settings (`app/api/rep-visits/settings`, `lib/rep-visits.ts`) and the bookable-clinic list in `app/api/medical-representatives/clinics`.
  - Tenant helpers in `lib/data/tenants.ts`: timezone, location code, subdomain check.
- **Tenant onboarding** (`lib/data/clinics.ts` createClinic): `app/api/tenants/onboard` and `scripts/onboard-tenant.ts` (`pnpm tenant:onboard`, now run with `--conditions=react-server`).
- **Check on the copied data:** every settings document, tenant timezone, location code and subdomain, and the rep-bookable list match Mongo (157 checks, 6 settings documents).

### Behavior changes in the settings and onboarding port
- **One transaction:** the tenant, its six standard roles, the admin profile, the admin login and the settings row are created together. The manual rollback after a failed step is gone.
- **Same email at once:** an advisory lock on the email serialises sign-ups, so two requests with one email can't both create a clinic. The second gets "email in use". A subdomain race ends on `tenants_subdomain_uq` and gets "subdomain taken".
- **Settings version:** a save is refused when `updatedAt` moved since the form loaded, including a save with no changed fields. Before, a no-op save skipped the check.
- **Ad files:** they live in a child table, so adding or removing one no longer bumps the settings version.
- **New settings rows** get the column defaults, including the default rep visit settings. The documents match Mongo after defaults are applied.
- **Referral code:** `redeemReferralCode` still runs on Mongo after commit, so it won't find a clinic that exists only in Postgres until the reps domain moves.
- **CLI wizard:** the sample medicines it creates still go to Mongo.

- **Patient record, staff side** (`lib/data/patients.ts`), the first part of the patients domain:
  - `app/api/patients` (list with search, filters and pages; register) and `app/api/patients/[id]` (read, edit, remove).
  - Patient codes: `nextPatientCode` (`lib/patient-schema.ts`) now draws from the Postgres counter for every caller, including the routes still writing patients to Mongo (public booking, self-registration, `v1/patients`), so there is one CLINIC-n sequence.
  - The patient counts of the plan limits (`lib/subscription-limits.ts`).
  - **Copy fix:** a subdocument `_id` that two patients share (the eMCR demo patient copied DEMO-0001's conditions) made the second row a reject. The second one now gets a derived id.
- **Check on the copied data:** counts, 7 list filters with their totals, and 25 records per clinic as read through `[id]` match Mongo (120 checks). The only differences are the 3 patients the copy rejects (open question 2) and the derived condition id above.

### Behavior changes in the patient record port
- **Removing a patient other records name:** when visits, appointments, bills, an eMCR account or other records still point at the patient, `DELETE /api/patients/[id]` answers 409 (`PATIENT_HAS_RECORDS`, "mark the patient inactive instead") and changes nothing. Mongo deleted the record and left those records pointing at nothing. Family links that name the deleted patient as guardian are removed with it.
- **Unlinking a shared record:** when the home clinic removes itself, the next clinic in order becomes home (positions are renumbered), as `$pull` shifted the array.
- **Defaults on every record:** the list now carries `segmentFlags`, `tags`, `medicalHistory`, `otpAttempts` and `sessionVersion` on older records too. Mongo's `.lean()` left them out where the document lacked them.
- **Subdocument `id`:** conditions and immunizations in `[id]` responses carry `_id` only. Mongoose's toObject also added an `id` copy on each.
- **An empty family history** (`{}`) is left out instead of sent empty.
- **Bad dates** in an edit or registration get a 400 naming the field; a blank birth date gets "Invalid patient data" (NOT NULL), as Mongoose's validator did.
- **Codes:** a skipped legacy code stays used (the counter isn't rolled back), as with Mongo.

- **Mobile refresh tokens** (`app/lib/refresh-tokens.ts`, `refresh_tokens`): issue, spend (single use, 60 s grace for a lost reply, reuse revokes the family), sign-out and the subject lookup, for both patients and reps. The module keeps its API; only its storage changed.

### Behavior changes in the refresh-token port
- **Expired rows are no longer removed by the database.** Mongo's TTL index deleted them; `refresh_tokens` waits for the cleanup cron (`delete where expires_at < now()`, see "Next"). Expired rows are already refused by every query, so this only affects table size.
- A subject that isn't a 24-hex id is refused with an error at issue, as `new Types.ObjectId` threw before.

- **Patient sign-in** (`lib/data/patient-auth.ts`): every read and write of a patient's sign-in fields (password, login QR, session version, signed-out tokens, login group) and every sign-in lookup.
  - `app/api/patients/auth/shared.ts` (phone-code, password and QR sign-in, login QR issue and revoke, the sign-in email check, the session rotation after a password change), `otp-scope.ts`, `self-qr.ts`.
  - Routes: `auth/otp/request`, `auth/otp/verify`, `auth/login`, `auth/token`, `auth/refresh`, `auth/setup-credentials`, `qr-login`, `self-qr/*`, `session` (GET profile through `getPatientRecord`, DELETE), `me/change-password`, `me/login-qr`, `[id]/login-qr`, `[id]/app-credentials`, and the "number on file" check of `emcr/auth/otp/request`.
  - `app/lib/dal.ts`: the patient session state (verify), `revokePatientSessions` and `revokePatientToken`.
  - Cross-clinic linking on phone-code sign-in (`linkRecordsByVerifiedPhone` in `me/_lib/linked-records.ts`).
  - The doctor names of the self-serve QR questions now come from `users` (`userNames` in `lib/data/users.ts`); that `User` read had been missed by the staff port.
- **Check on the copied data:** for 150 phone numbers, 100 records and every password email, the record a phone code opens, the records on a number, the password candidates, the session state, the token subject and the link candidates match Mongo (602 checks). The only difference is CLINIC-0002, which the copy rejects (open question 2).

### Behavior changes in the sign-in port
- None intended. A `tenantId` in a sign-in body is compared in lower case; a token whose `patientId` isn't an id is refused before any lookup (Mongo threw a CastError, which ended the same way).
- **Must move together before cutover:** the patient app `me` route reads `hasPassword` from Mongo (moves with `me/*`). The eMCR account sign-in now reads the session version from Postgres.

- **Phone codes** (`lib/otp.ts`, storage in `lib/data/otp-challenges.ts`, `otp_challenges`): every flow's codes (patient, eMCR, public booking and registration, rep sign-up and sign-in). The provider logic (Twilio Verify or a local hash) is unchanged; only storage moved. The attempt count is raised under a row lock, so parallel guesses still can't pass the limit, and a right code is spent once (delete only if no other attempt has counted since).
  - No comparison on the copy: challenges live 10 minutes and nothing reads old ones.

### Behavior changes in the phone-code port
- `consumeOtp` returns `patientId` as a string (was an ObjectId); every caller already compared it as a string.
- Expired challenges wait for the cleanup cron instead of Mongo's TTL index; every query already ignores them.

- **Family links** (`lib/patient-family.ts`, storage in `lib/data/patient-family.ts`, `patient_guardians`): who may act for whom (`familyAccess`, `canActFor`), the family list and phone suggestions, adding a minor by phone, staff link and unlink, the guardians a push also goes to, and `personRecordIds`. `linkedRecords` (`me/_lib/linked-records.ts`) reads the login group from Postgres too.
  - **Bridge:** `linkedRecords`, `personRecordIds` and `guardianRecordIds` still return ObjectIds, because about 25 `me/*` routes and other callers still query Mongo with them. Drop the wrapping when the patient app moves.
  - **Check on the copied data:** 560 checks match Mongo, but the local copy has no guardian links or login groups and only 7 adults, so it proves little. The integration test (`patient-family.int.test.ts`) is the real check.
  - **Fixed on the way:** Drizzle leaves column names unqualified in a select list, so `${patients.id}` inside a correlated subquery binds to the inner table's own `id`. The subqueries now name `"patients"."id"` outright; `tenantIdsSql` in `patient-auth.ts` was right only because `patient_tenants` has no `id`.

### Behavior changes in the family port
- Guardian links on a record are read in the order they were added (`added_at`, then id); Mongo used array order, which was the same thing.
- A staff link's `addedBy` that isn't an id is stored as null (it was dropped before too).

- **eMCR accounts, part 1: the account core** (`lib/data/emcr-accounts.ts`, `emcr_accounts`, `emcr_account_dependents`): `lib/emcr/account.ts` (account lookups, dependents and who they open, attachSelf with the merge of a password-made account, the session subject), `session.ts` (phone-code sign-in, terms, the account view), `password.ts` (account password, the person's other patient passwords, clinic tie), `login-id.ts`, and the account half of `app/lib/dal.ts` (state, password-change check, session version, sign-out everywhere). `app/lib/dal.ts` no longer imports Mongo.
  - Routes: `emcr/account/password` (also the guardian session reissue, which read the patient's session version from Mongo), the account reads in `emcr/auth/claim` and `emcr/invite/redeem`, the account-dependent removal in `me/family/[id]`, and the account parts of `[id]/app-invite`.
  - **Check on the copied data:** the 5 local accounts read the same, and the session subject matches for the 3 with a holder record (13 checks). No local account has dependents or a password, so `emcr-accounts.int.test.ts` is the real check.
  - **Fixed on the way:** a `Date` inside a raw `sql` template isn't serialized by postgres.js (it throws); use the `gt()`/`lt()` helpers or `.toISOString()`.

### Behavior changes in the eMCR account port
- **Merging accounts** (attachSelf, a password-made account folded into the phone account) now moves the invites, access requests, activation codes and share links that named the folded account to the surviving one. Mongo left them pointing at a deleted account; the foreign keys don't allow that.
- `revokeEmcrAccountSessions` revokes the account's share links in Postgres. Share links are still written to Mongo until they move (next part); before cutover the two don't meet.
- `consumeOtp`, the account reads and `redeemInvite` return ids as strings.

- **eMCR accounts, part 2: vouchers and the paid year** (`lib/data/emcr-vouchers.ts`, `voucher_batches`, `activation_codes`, the activation columns of `emcr_accounts`): `lib/emcr/activation.ts` (making codes, the voucher sheet, redeeming, manual grants), `lib/emcr/vouchers.ts` (the console overview), `lib/platform-emcr.ts` (batch page and sheet), `lib/automations/emcr-renewal.ts`, and the routes `platform/vouchers`, `platform/vouchers/[id]`, `platform/emcr-accounts` and `emcr/activation/redeem`.
  - Redeeming still claims the code in one conditional update (`unsold` → `redeemed`) and extends the year in one `UPDATE` computed from the stored expiry, so two codes redeemed at once both count (tested in parallel). A renewal reminder step is claimed with `array_append` only while the expiry is unchanged.
  - **Check on the copied data:** the 3 local batches load, the 2 accounts with a paid year match (plan and expiry), and the active count and renewal window match. The local copy has **no activation codes**: the dev-db scrub strips `codeEncrypted`, which the copy requires. `emcr-vouchers.int.test.ts` is the real check.

### Behavior changes in the voucher port
- **A batch and its codes are written in one transaction.** Mongo wrote the batch, then the codes, and deleted both by hand if the codes failed. Only a taken batch number (`voucher_batches_batch_number_uq`) is retried.
- `platform/emcr-accounts` reads the holder's name through the family records; `createdAt` is null only if the account vanished between the two reads.
- `redeemActivationCode` and `grantActivationManually` take string ids.

- **eMCR accounts, part 3: claims, invites and access requests** (`lib/data/emcr-invites.ts`, `emcr_invites`, `emcr_invite_dependents`, `emcr_access_requests`): `lib/emcr/claim.ts` (record claiming after the phone code), `lib/emcr/invite.ts` (issue, preview, redeem, revoke), and the routes `emcr/access-requests`, `emcr-requests`, `emcr-requests/[id]`, `patients/[id]/app-invite` and `patients/self-qr/issue`. The `emcr/invite/*` routes needed no change (they only call `lib/emcr/invite.ts`). eMCR no longer reads `EmcrInvite` or `EmcrAccessRequest` from Mongo.
  - New helpers: `addEmcrDependents` and `emcrAccountsByIds` (`lib/data/emcr-accounts.ts`), `claimCandidatesOnPhone` (`lib/data/patient-family.ts`), `activeClinicName` (`lib/data/tenants.ts`).
  - **Check on the copied data:** 4,174 checks (claim candidates for 300 phone numbers, request-access candidates for every clinic over 40 birth dates, the contact fields of every patient, request lists per clinic). The only 3 mismatches are the 3 patients the copy rejects (see the open data questions). The local copy has no invites or access requests, so `emcr-invites.int.test.ts` is the real check.

### Behavior changes in the invite and request port
- **One pending request per person, enforced.** "Request access" and the adult-profile request were Mongo upserts with no unique index behind them, so two requests at once could make two rows. Each upsert now runs in a transaction holding an advisory lock on the request's key. Tested with parallel requests.
- **Account dependents are added under a row lock** (`addEmcrDependents`), so parallel additions get distinct positions and never list one patient twice. Approving an adult-profile request for a holder without their own record replaces any earlier link to that patient in one transaction (Mongo did `$pull`, then `$push`).
- An invite's extra records (`dependentIds`) come back sorted by id, not in the order staff picked them. Only the preview's list of names shows the order.
- `issueInvite`, `revokeInvites`, `sendInviteSms` and `InviteLean` use string ids.

- **Patients, staff side part A: per-patient sub-routes** (`lib/data/patient-notes.ts`, `patient_notes`, `patient_attachments`, `patient_guardians`): `patients/[id]/guardians`, `notes`, `notes/[noteId]`, `files/[fileId]`, `upload`, `tenants` and `sms-preference`.
  - New helpers: `patientContacts` (moved from the eMCR module into `lib/data/patients.ts`, re-exported there), `addPatientAttachment`, `getOwnPatientAttachment`, `removeOwnPatientAttachment`, `patientAttachmentBytes`, `attachmentDoc`; `guardianLinksOn` and `dependentsAtClinic` (`lib/data/patient-family.ts`); `clinicsPublicInfo` (`lib/data/tenants.ts`).
  - `storeAttachment` (`lib/attachment-file.ts`) takes a `usedBytes` callback instead of a Mongo model and filter. The visit and lab-result upload routes pass `mongoAttachmentBytes(...)` until they move.
  - `patients/[id]/messages` stays on Mongo: it sends through `lib/notify.ts` and moves with messaging.
  - **Check on the copied data:** the local copy has no notes, patient files or guardian links (6 clinic-info checks match). `patient-records.int.test.ts` is the real check.

### Behavior changes in the per-patient port
- **Parallel uploads to one patient** get distinct positions (the patient row is locked while a file is added). Mongo `$push` had no positions to collide.
- **A file opens or deletes only while the patient is still at the uploading clinic.** Before, `patientTenantFilter` gave the same result, so this is the same rule in one query.
- The upload answer is the new file's details (without `url`), as before; it is no longer null when the patient vanished mid-upload (that answers 404).
- Removed `ownAttachmentMatch` (`lib/patient-attachments.ts`), a Mongo `$elemMatch` helper nothing uses now.

- **Patients, staff side part B: the roster** (`lib/data/patient-roster.ts`): `patients/insights`, `patients/possible-duplicates`, `patients/export`, `patients/public` (self-registration), `v1/patients` and `v1/patients/[id]` (public REST API), `reports/demographics`, and the welcome message (`lib/automations/welcome-messages.ts`).
  - New helpers: `patientInsights`, `demographicsReport`, `possibleDuplicatePatients`, `apiListPatients`, `apiGetPatient`; `exportClinicPatients` and `clinicHasPatientEmail` (`lib/data/patients.ts`). `createClinicPatient` takes `{ selfRegistered }`.
  - **`patient.created` webhook:** Mongoose's save hook sent it for every new patient. Postgres has no hook, so `patientCreatedWebhook` (`lib/webhook-model-hooks.ts`) is called by each route that creates a patient there: staff registration, self-registration and `v1/patients`. The staff registration port had missed it; fixed here.
  - `broadcast`, `communications/broadcast` and `communications/bulk` move with messaging (they send through SMS/email and pick by last visit). The remaining staff patient routes (`[id]/alerts`, `clinical-summary`, `[id]/export`, `record`, `vitals`, `patients/appointments`) read visits and appointments and move with them.
  - **Check on the copied data:** insights, demographics, the v1 pages, the duplicate check and export for one clinic's 3,607 patients (54 checks). The 6 differences all come from the 3 records the copy rejects (open question 2).

### Behavior changes in the roster port
- **Address no longer required.** Mongoose required street, city, state and zip code on every save; Postgres keeps them nullable (see the schema notes). Staff registration (ported earlier, not noted then), self-registration and `v1/patients` now accept a record without an address. `v1/patients` still requires one in its own schema.
- **Self-registration errors:** a missing required field answers 400 "Validation error occurred" (Mongoose listed the failing fields). The 409 for a duplicate key is gone: the only unique key is the patient code, which is retried.
- **Name matches in the duplicate check** compare with `lower()`, not a case-insensitive regex; the same for ASCII names.
- Age bands, months and days are counted in SQL with the same boundaries and the clinic's timezone; ties in the tag and city lists sort by byte order, as Mongo did.

- **Appointments, staff side** (`lib/data/appointments.ts`): `appointments` (list, book), `appointments/[id]` (read, edit, delete), `[id]/confirm` (the patient's confirm/cancel links, with `processConfirmationResponse`), `[id]/video`, `summary`, `reminders/sms`, `appointments/public` (website booking), `v1/appointments` and `v1/appointments/[id]`, the appointment counts of the plan limits, and `resolvePublicTenant` (`lib/public-tenant.ts`).
  - `lib/appointment-booking.ts`: `findDoctorConflict`, `nextAppointmentCode` and `nextWalkInNumber` now use Postgres for every caller (the APT and walk-in counters are the Postgres ones, as with patient codes). `isSlotDuplicateError` knows both the Mongo duplicate-key error and `SlotTakenError`.
  - **Webhooks:** `appointmentCreatedWebhook` and `appointmentStatusWebhook` (`lib/webhook-model-hooks.ts`) replace the save and update hooks for Postgres writes; `onAppointmentStatusChanged` reads Postgres.
  - Still on Mongo and moving with their domains: the patient app's booking (`patients/appointments*`, `me/appointments*`, `me/check-in`), the queue and its automations (`queue-from-appointment`, `appointment-from-queue`), waitlist fill, insurance verification, smart assignment, the confirmation and reminder senders, recurring appointments, follow-up scheduling, no-show handling, and the readers in doctor stats, dashboards and reports. Before cutover they don't see appointments booked through the ported routes.
  - **Check on the copied data:** counts and ids, 40 populated records, a month of day counts and the v1 page for the one local clinic with appointments: 50 checks, no differences beyond the two defaults below.

### Behavior changes in the appointments port
- **Website booking asks for birth date and sex** (decided 2026-12-10). The form (`PublicBookingClient`) always shows both, so it doesn't reveal who is already a patient; the server requires them only when it creates a new patient record (400 "Please enter your date of birth and sex."). Mongo saved such records without them (`validateBeforeSave: false`); Postgres keeps both NOT NULL. Website bookings now also send `patient.created` for a new record.
- **The public doctor list** sends the specialty's name as `specialization` (from `specializations`); Mongo selected a `specialization` field the Doctor model doesn't have.
- **Deleting an appointment** clears the links that pointed at it (queue entries, visit follow-ups, referrals, documents, waitlist, recurring and waitlist-fill links). Mongo deleted it and left them dangling.
- **Validation:** a booking without a doctor or provider, or without a date and time or scheduledAt, answers 400 "Invalid appointment data". Mongoose's pre-save hook threw a plain error (500).
- **Response shape:** single reads and writes no longer carry Mongoose's virtuals (`id`, `computedScheduledAt`, `computedDate`, `computedTime`); no client reads them. Older records now carry `modality: 'in-person'`, and a record without a doctor omits `doctor` instead of sending `doctor: null`.
- The confirm link's "yes" on a record already confirmed changes nothing and sends no webhook, as before; "no" now also sends no webhook when nothing changes.

## Still on Mongo in these files
- `app/lib/dal.ts`: the patient and eMCR session functions (Patient, EmcrAccount, HealthSummaryShareLink). They move with the patients domain.
- `lib/audit-log.ts`, `lib/audit-log-query.ts`, `lib/audit-archive.ts`, and `lib/account.ts` `loadAccountActivity` (audit reads). They move with platform.
- **Doctor reads in other domains** still populate Doctor from Mongo: appointments, queue, invoices, referrals, waitlist, patient-app routes, reports, automations, `lib/clinic-website.ts`, `lib/rooms-page.ts`, `lib/payments/accounts.ts`, `app/(app)/admin/payment-accounts`. They move with their domains. Until then, a doctor added through the API exists only in Postgres and those screens don't list them; this is expected before cutover.
- `app/api/doctors/[id]` DELETE counts appointments, visits and prescriptions in Mongo before removing a doctor.
- **Patient reads and writes elsewhere:** about 140 files still use `models/Patient` (the other `app/api/patients/*` routes, the patient app under `me/`, patient sign-in and sessions in `app/lib/dal.ts` and `auth/shared.ts`, appointments, visits, billing, reports, automations). Before cutover, a patient registered through `/api/patients`, self-registration or `v1/patients` exists only in Postgres, and the screens still on Mongo don't find them. `revokeAllPatientAccess` after a phone change still runs on Mongo.
- **Tenant model:** about 50 files still read `models/Tenant` (subscription, platform console, patient app, emcr, reps, automations, public tenant lookups). They move with their domains; a clinic onboarded now is missing from them before cutover.
- `lib/clinic-settings-page.ts`: AuditLog, Counter and Invoice reads. `app/api/medical-representatives/clinics`: the Tenant query.
- Specialty reads in `app/api/patients/_lib/doctor-summary.ts`, `app/api/patients/me/referrals/_lib/referral-view.ts`, `app/api/referrals/form-context`, `lib/appointments-page.ts`, `lib/clinic-website.ts` and `lib/referral-letter.ts`.

## Next
- **Web app first (decided 2026-12-10):** the queue and visits next (with the patient routes that read them and the appointment automations above), then prescriptions and lab, billing and HMO, inventory, platform, messaging (with `broadcast`, `communications/*`, `[id]/messages`), reports, automations.
- **Then the apps' APIs**, before the single cutover: mobile devices and health-summary share links (the rest of `revokeAllPatientAccess`, `lib/push-notifications.ts`, `lib/health-summary-share.ts`), the patient app (`me/*`), eMCR and the rep app.
- `models/staff-user-link.ts` is still used by the Doctor and Admin models (seed scripts) and the rep app sign-up (`INITIAL_PASSWORD_LOCAL`). Remove it when the reps domain moves.
- `user_permissions.permission_id` has no ON DELETE CASCADE (see the roles port).
- **Cleanup cron** for the tables whose Mongo TTL index is gone (the `// TTL:` comments in `lib/db/schema`), starting with `refresh_tokens` and `otp_challenges`.
