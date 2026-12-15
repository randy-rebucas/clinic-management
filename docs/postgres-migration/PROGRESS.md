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
- **Check on the copied data:** for 150 phone numbers, 100 records and every password email, the record a phone code opens, the records on a number, the password candidates, the session state, the token subject and the link candidates match Mongo (602 checks). The only difference is one of the 3 patients the copy rejects (open question 2).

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
  - Still on Mongo and moving with their domains: the patient app's booking (`patients/appointments*`, `me/appointments*`, `me/check-in`) and the readers in doctor stats, dashboards and reports. (The waitlist, insurance, assignment, confirmation, reminder, recurring and follow-up automations moved later; see below.) (The queue automations and no-show handling moved with the queue.) Before cutover they don't see appointments booked through the ported routes.
  - **Check on the copied data:** counts and ids, 40 populated records, a month of day counts and the v1 page for the one local clinic with appointments: 50 checks, no differences beyond the two defaults below.

### Behavior changes in the appointments port
- **Website booking asks for birth date and sex** (decided 2026-12-10). The form (`PublicBookingClient`) always shows both, so it doesn't reveal who is already a patient; the server requires them only when it creates a new patient record (400 "Please enter your date of birth and sex."). Mongo saved such records without them (`validateBeforeSave: false`); Postgres keeps both NOT NULL. Website bookings now also send `patient.created` for a new record.
- **The public doctor list** sends the specialty's name as `specialization` (from `specializations`); Mongo selected a `specialization` field the Doctor model doesn't have.
- **Deleting an appointment** clears the links that pointed at it (queue entries, visit follow-ups, referrals, documents, waitlist, recurring and waitlist-fill links). Mongo deleted it and left them dangling.
- **Validation:** a booking without a doctor or provider, or without a date and time or scheduledAt, answers 400 "Invalid appointment data". Mongoose's pre-save hook threw a plain error (500).
- **Response shape:** single reads and writes no longer carry Mongoose's virtuals (`id`, `computedScheduledAt`, `computedDate`, `computedTime`); no client reads them. Older records now carry `modality: 'in-person'`, and a record without a doctor omits `doctor` instead of sending `doctor: null`.
- The confirm link's "yes" on a record already confirmed changes nothing and sends no webhook, as before; "no" now also sends no webhook when nothing changes.

- **Queue and rooms** (`lib/data/queue.ts`, `lib/data/rooms.ts`, the first visit reads in `lib/data/visits.ts`): `queue` (list, add), `queue/[id]` (read, change, cancel), `[id]/qr-code`, `[id]/vitals`, `queue/check-in` (staff and kiosk), the queue board (`lib/queue-display.ts`), `rooms` and `rooms/[id]`, the rooms page (`lib/rooms-page.ts`), the "At lab" list (`lib/lab-at-lab.ts`; its lab tests are still Mongo), and the queue sync when a visit opens, closes or is cancelled (`visits/[id]`, `visits/[id]/context`).
  - The queue helpers: `lib/queue-entry.ts`, `lib/queue-position.ts`, `lib/queue-consult.ts` and `lib/queue-wait.ts` use Postgres; `lib/queue-number.ts` is gone (`nextQueueNumber` is in `lib/data/queue.ts`, same counter keys). The Mongoose hooks are done in the data layer: the number on create, and `consultationDuration` whenever an entry is saved as completed.
  - Automations: `queue-auto-call`, `queue-notifications`, `queue-optimization`, `queue-from-appointment`, `appointment-from-queue`, `end-of-day-cleanup` and `no-show-handling`. The two that close appointments send `appointment.status_changed` themselves (the Mongo update hooks did).
  - **The patient app keeps its own Mongo queue** until it moves: `me/check-in` and `me/queue` use `app/api/patients/me/_lib/legacy-queue.ts` (the old number, create and position code). Before cutover, a patient who checks in from the app is in the Mongo queue only, and staff don't see them.
  - **Check on the copied data:** the order and populated fields of up to 400 entries in three status groups, places in line, live entries, and consult averages on the five busiest days, for the one local clinic with a queue: 227 checks, no differences. The local data has no rooms or bookings with a room; the integration test covers those.

### Behavior changes in the queue port
- **Queue optimization** keeps a patient with a doctor of the same specialty when it moves them, and only to an active doctor. Mongo compared a `specialization` field the Doctor model doesn't have, so it never applied that rule.
- **Adding to the queue with a visit** checks the visit is the clinic's (404 "Visit not found"); Mongo stored any id.
- **Closing a visit** saves the queue entry only if its status hasn't changed since it was read, and works out the consult length; a desk that got there first wins. The Mongo update did neither.
- **Response shape:** writes return the lean shape (no `__v`); a cleared field is left out instead of sent as `null`. Room responses carry their empty `schedule` and `availabilityOverrides` lists as before; the room list leaves them out, as it did.
- **Validation:** a bad doctor or room id in a queue change answers 404 "not found" as before; the Mongoose validation 400s ("Invalid queue entry data", "Invalid room data") can no longer happen, since every field is checked by the route's schema first.

- **Visits** (`lib/data/visits.ts`): `visits` (list, create), `visits/[id]` (read, change, delete), `[id]/context`, `[id]/files/[fileId]`, `[id]/upload`, `visits/insights`, `visits/reminders`; the patient routes that read visits: `patients/[id]/record` (its appointments block moved too: `patientAppointmentsSummary`), `[id]/clinical-summary`, `[id]/vitals` and `[id]/export` (the patient comes from `getClinicPatientForExport`); the monthly visit count in `lib/subscription-limits.ts`. `nextVisitCode` moved from `lib/clinical-codes.ts` to `lib/data/visits.ts` (same counter key).
  - The Mongoose validate hook (a signature with some parts must have all three; one with none is dropped) is done in `visitValues`; `signedAt` is set there when missing.
  - **Still on Mongo:** the invoice in `[id]/context` and `record` (it moves with billing; it is queried by the visit id, which is the same). The prescriptions, lab tests, the prints, `lib/document-seal.ts`, `prescription-from-visit`, `front-desk` and `visit-summaries` moved with prescriptions and lab (see below). `invoice-generation` still reads the visit from Mongo, so before cutover it doesn't find a visit written here; it moves with billing. The patient app's `me/visits*`, `me/vitals` and feedback routes move with the patient app.
  - **Check on the copied data:** 400 visits field by field (with diagnoses, medicines, files and order links), the status-ordered first page and total, status counts, visits per day and top diagnoses for each clinic, and the vitals history and visit count of each clinic's 15 busiest patients: 442 checks. The one difference, on 395 visits, is `treatmentPlan.followUp.date: null`, which is now left out (below).

### Behavior changes in the visits port
- **Deleting a visit** that a prescription, lab test, invoice or other record points at answers 409 `VISIT_HAS_RECORDS` ("…Cancel the visit instead."); Mongo deleted it and left them dangling. A queue entry linked to the visit lets go of it and the delete goes ahead.
- **Linked orders:** `prescriptions`, `labsOrdered`, `imagingOrdered` and `proceduresPerformed` are returned as id lists, in no set order; the visit read populated them, but no screen reads them there (the visit page uses `[id]/context`). Ids sent for them that aren't this clinic's are dropped; Mongo stored any id.
- **Clearing the visit date** (`date: null`) keeps the stored date; the column is required. Mongo stored null.
- **Stored shape:** vital signs sent as strings are stored as numbers and `''` as nothing, as Mongoose cast them; a vital that isn't a number answers 400 "Invalid visit data" (Mongoose's CastError did too). Unknown physical-exam keys are dropped, as Mongoose's strict schema did. `vitals`, `physicalExam` and `soapNotes` with nothing in them are left out, as Mongoose's minimize did.
- **Response shape:** lists and writes return files without their contents (`attachments[].url`); the list used to send them. A cleared field is left out instead of sent as `null` (for example `treatmentPlan.followUp.date`). The patient JSON export no longer carries the patient's password hash, login secrets, profile photo or the other clinics' ids (the FHIR export never used them).
- **Files** are served by the file's id within the visit, as before; uploads now lock the visit so two at once get their own positions.

- **Appointment automations** (`lib/data/appointments.ts`, `lib/data/visits.ts`, new `lib/data/waitlist.ts` and `lib/data/assignment.ts`, `lib/db/claims.ts`): the confirmation request and reply (`appointment-confirmation`), day-before reminders for appointments and follow-up visits (`appointment-reminders`), the no-show policy (`auto-cancellation-policies`), follow-up booking (`followup-scheduling`), insurance checks (`insurance-verification`), recurring appointments (`recurring-appointments`), smart assignment (`smart-assignment`), the waitlist and its fill (`waitlist-management`, the staff `waitlist` route), SMS replies (`webhooks/twilio`) and the doctor's calendar feed (`staff/[id]/calendar.ics`). `lib/automations/shared.ts` lists clinics, reads one clinic and finds staff by role from Postgres (`listActiveTenantZones`, `getTenantZone`, `tenantStaffByRole`), so every automation, `end-of-day-cleanup` and `no-show-handling` included, now runs over the Postgres clinics.
  - **Claims for sends** (`claimFree` in `lib/db/claims.ts`): an appointment reminder, a follow-up reminder and a cancellation offered to the waitlist are each claimed with one conditional `UPDATE … RETURNING`; a claim older than 15 minutes is free again. A send that delivered nothing gives its claim back.
  - **Tests:** `__tests__/integration/appointment-automations.int.test.ts` (12 tests: the claims, no-show counts, the insurance mark, two recurring runs racing, follow-up booking, the waitlist claim and fill, assignment, clinic and staff lists, the phone lookup, the calendar feed). The unit tests for reminders, insurance, the waitlist route and `forEachTenant` now mock the data layer.
  - **Still on Mongo:** the patient app's waitlist join (`patients/me/waitlist`) keeps a Mongo copy of the old join in `me/waitlist/_lib/legacy-waitlist.ts`; it moves with the patient app, and an entry made there is in Mongo only before cutover. `claimForSend`/`releaseClaim` in `shared.ts` stay for the lab notifications. The other readers of `models/Appointment` move with their domains: doctor stats, reports, documents, referrals, the patient app's booking, data retention, the compliance export, the platform console, patient erasure, the daily and periodic reports, staff performance and patient re-engagement.

### Behavior changes in the appointment automations port
- **Insurance:** the patient record has no insurance field (Mongo's schema had none and nothing wrote one), so every patient checked reads as having no insurance on file. The appointment is marked checked before the check runs, so two runs never check it twice; a check that fails isn't retried.
- **Follow-up booking** runs in one transaction with the visit row locked: it links an active appointment the patient already has that day, or books one for the provider's doctor with the next code. Two runs can no longer book two.
- **Recurring appointments:** making the next occurrence holds an advisory lock on the parent, so two runs make it once (tested). An occurrence is skipped when the parent already has one, or the patient already has an appointment that day.
- **Smart assignment** reads doctors, their bookings that day and the patient's past visits in a few batched queries instead of several per doctor. It assigns only an appointment that still has no doctor and no provider; if the doctor's slot is taken (the slot unique index), that appointment reports an error and the run goes on.
- **Waitlist:** one waiting entry per patient per clinic is enforced by the partial unique index; adding again updates it. A claimed entry that can't be booked goes back on the list. The new appointment, the entry's link and the cancelled appointment's `waitlistFilledBy` are written in one transaction.
- **SMS replies** (YES/NO) change an appointment only while it is pending, scheduled or confirmed, and send the `appointment.status` webhook. The reply is matched to a patient at the appointment's own clinic.
- **Webhooks:** appointments made by the automations (follow-up, recurring, waitlist fill) send `appointment.created`; Mongoose's hook did this before.
- **`getTenantStaff`** returns `_id`, `name` and `email` for staff with the role at the clinic or the system role; the `select` argument is ignored.
- **Calendar feed:** the doctor's login and profile are read in one query; a doctor whose profile has no clinic gets 401. The response is unchanged.

- **Prescriptions and document seals** (new `lib/data/prescriptions.ts`, `lib/data/document-seals.ts`, `lib/data/doctor-stats.ts`; `lib/data/visits.ts`, `lib/data/appointments.ts`, `lib/data/doctors.ts`): the staff routes `prescriptions`, `[id]`, `[id]/dispense`, `[id]/print`, `insights`, `check-interactions` and the signed link `rx/[token]`; `lib/document-seal.ts` (seals are stored, numbered, verified and revoked in Postgres; the prescription, medical certificate and lab request documents load from Postgres); the visit prints `[id]/print/medical-certificate` and `[id]/print/lab-request` (`lib/medical-certificate.ts` `loadVisitForCertificate`); the automations `prescription-from-visit`, `prescription-refills`, `prescription-expiry-warnings`, `medication-adherence`, `front-desk`, `front-desk-catchup` and `visit-summaries`; and the prescription and visit reads in `visits/[id]/context`, `patients/[id]/clinical-summary`, `record` and `export`, `ai-scribe`, `lib/clinical-abstract.ts`, `lib/medical-records.ts`, `lib/medicines-page.ts`, `document-requests/[id]`, the doctor delete check and doctor stats (`doctors/[id]`, `doctors/_lib/doctor-stats.ts`). The visit existence checks in `documents`, `documents/[id]`, `invoices` and `invoices/[id]` read Postgres. `lib/clinical-codes.ts` (no callers) was removed.
  - **Tests:** `__tests__/integration/prescriptions.int.test.ts` (19 tests: codes per clinic and the seeded counter, medicine links, update and delete, list filters and search, a patient's prescriptions and counts, a visit's prescriptions, dispense positions including four racing at once, printed copies, sent markers, the reminder slot, prescription-from-visit three at once, insights, medicine usage, the doctor counts and stats, the seal store, revoking since a date, the sealed document loaders). The unit tests for dispense, seals, front desk, the certificate print, document requests and the refill push now mock the data layer.
  - **Check on the copied data:** for all 4,783 prescriptions and 5,169 visits, the seal canonical form (prescription, medical certificate, lab request) computed from Postgres equals the one from Mongo, and each prescription's status and dispense count match. All 543 seals were copied; every seal signature verifies the same against the Postgres row as against the Mongo one (the local copy's prod seals fail on both, because the local key differs).
  - **Still on Mongo:** stock deduction on dispense (`Inventory`, `recordMovement`) moves with inventory, and dispensing stores the prescription id on the movement. Lab results moved next (see below). Invoices in `front-desk*`, doctor stats and the visit context move with billing. Medicines (the catalogue) move with inventory. The patient app's `me/prescriptions*`, `me/notifications`, the self QR and the health summary move with the patient app; the compliance export, data retention, patient erasure, periodic reports and staff performance move with platform and reports.

### Behavior changes in the prescriptions port
- **Seals move to Postgres** in this step, with prescriptions and visits, so every seal's document is read from the same database. A seal's print number comes from a counter (`seal:<type>:<id>`, seeded from the count) instead of a count at print time, so two prints at once get different numbers. A serial taken by another seal is drawn again, up to three times.
- **The lab request's tests** are listed in the order the tests were made (lab `createdAt`, then id): the visit's links are a join table without positions. The copied data hashed the same for every visit.
- **Medicine links:** a `medicineId` that isn't one of the clinic's medicines in Postgres is dropped when a prescription is written. Before cutover that is every link, because medicines are still in Mongo.
- **Deleting a prescription** that a stock movement names answers 409 `PRESCRIPTION_HAS_RECORDS` and changes nothing.
- **Dispensing** records the dispense at the position the pharmacist's screen read, and only while the prescription is open; a dispense that landed in between makes the second one fail with 409 and the stock is put back, as before (tested with four at once).
- **Prescription from a visit** holds an advisory lock on the visit, so a visit saved twice at once makes one prescription (tested with three at once).
- **Medical records and the clinical abstract** read the patient from Postgres.
- **Doctor stats:** appointments, visits and prescriptions are grouped in Postgres; invoices are still summed per visit in Mongo and then given to the visit's provider read from Postgres.
- **Sent markers** (expiry warnings, refill reminders) are kept as a sorted set, as `$addToSet` kept them unique.

- **Lab results** (new `lib/data/lab-results.ts`): the staff routes `lab-results` (list, order list, create), `[id]`, `[id]/notify`, `[id]/upload`, `[id]/files/[fileId]`, `[id]/request-form`, `insights`, `at-lab`, `third-party/send` and `third-party/webhook`; `lib/lab-orders.ts`, `lib/lab-result-schema.ts` (the LAB code), `lib/lab-at-lab.ts`; the `lab_request_form` seal and the lab request's tests in `lib/document-seal.ts` and `visits/[id]/print/lab-request`; `lib/automations/lab-notifications.ts`; and the lab blocks of `visits/[id]/context`, `patients/[id]/clinical-summary` and `record`, `lib/clinical-abstract.ts`, `lib/medical-records.ts`, `visit-summaries` and the link check in `documents/[id]`. `claimForSend`/`releaseClaim` (Mongo) are gone from `lib/automations/shared.ts`; every send claim uses `claimFree`. The unused `checkAbnormalLabValues` was removed.
  - **Tests:** `__tests__/integration/lab-results.int.test.ts` (14 tests: the seeded LAB counter, an order saved together and linked to its visit, all-or-nothing, request and partner-lab updates, populate scoping and the hidden API key, list filters and search, the order list with tests in placing order, history, live order tests, the at-lab list, patient and visit reads, insights, files and completing by file, the webhook match and partner result, notification claims and retirement, the results-in notice once per test). The unit tests for creating orders, partner sends, lab staff rules and document requests now mock the data layer; `lab-order-create.test.ts`, which failed on main too, passes.
  - **Check on the copied data:** all 13 local lab results read the same through Postgres (codes, status, values, flags, dates, request, partner lab, files), and every lab request form hashes the same for its seal; the visits' test lists, list totals, the order list's first page, status counts and patient counts match. The only differences are copy facts already in the transform notes: an empty `referenceRanges` (`{}`) becomes null, and the demo rows' undeclared `request.clinicalIndication` is dropped.
  - **Still on Mongo:** the patient app's `me/lab-results*` and `me/notifications` move with the patient app; the compliance export, data retention, patient erasure, periodic reports and storage totals (`storage-tracking`, `storage-optimization`) move with platform and reports. Until storage moves, files added to a lab result in Postgres aren't counted in the clinic's storage total (as for visit files).

### Behavior changes in the lab port
- **An order is one transaction:** its tests and the visit links are written together, so the manual clean-up after a failed save is gone.
- **The LAB counter** is seeded in SQL from the `LAB-<n>` part of request and order codes, as before.
- **Lists:** the order list groups in SQL and matches filters test by test, as the aggregation did. Tests of one order are sorted numerically by request code everywhere (`LAB-000123-10` after `-9`); the `[id]` order tests were sorted as text before.
- **Partner lab results** are matched in SQL; a test with no lab code counts as "not one of the labs with their own secret", as Mongo's `$nin` matched a missing field.
- **Telling the patient** reads the patient only if they are still at the clinic (Mongo's populate wasn't scoped there). The send claim is `claimFree` with the same 15-minute hold.
- **Upload:** adding a file and completing the test happen in one transaction with the test row locked, so parallel uploads get their own positions.
- **The top tests** in the insights name each test as first written (by creation), as Mongo's `$first` did.

- **Billing and HMO** (new `lib/data/invoices.ts`, `lib/data/payers.ts`, `lib/data/hmo-claims.ts`, `lib/data/philhealth-claims.ts`, `lib/data/payment-accounts.ts`; `lib/hmo-claims.ts` and `lib/philhealth-claims.ts` are replaced by the data files): the staff routes `invoices` (list, create, `[id]`, `[id]/payment`, `[id]/receipt`, `[id]/pay-link`, `[id]/claims/[claimId]`, `outstanding`, `patient-context`, `insights`), `v1/invoices` and `[id]`, `hmos` and `[id]`, `hmo-claims` (all of it, with the transmittal print), `philhealth/case-rates`, `philhealth/claims` (list, export, `[id]`, `[id]/worksheet`), `philhealth/insights`, `payment-accounts` (list, create, `[id]`, `[id]/test`), `payments/webhook/[provider]/[token]`, the admin payment-accounts page (with its doctor list) and the public pay page (`pay/[token]`, checkout, claim); `lib/invoice-payments.ts`, `lib/payments/accounts.ts`, `lib/payments/invoice-pay.ts`, `lib/paymongo-apply.ts` (the old platform-account invoice links were removed on 2026-12-14, after their 30 days), `lib/bir-issue.ts`, the receipt seal in `lib/document-seal.ts`, `lib/clinic-settings-page.ts` (BIR counters and last serial), `lib/services-page.ts` (service usage); the automations `invoice-generation`, `front-desk`, `front-desk-catchup` and `payment-reminders`; and the billing blocks of `patients/[id]/record`, `outstanding-balance`, `alerts`, `visits/[id]/context`, `doctors/_lib/doctor-stats` and the link check in `documents/[id]`.
  - **Tests:** `__tests__/integration/billing.int.test.ts` (21 tests: invoice numbers, payments and the overpayment guard, racing payments, stale edits, one invoice per visit under a race, open balances, service usage; one default account per owner, the QR left out of lists, webhook lookup, checkout matching, the 50 kept checkouts, claims confirmed once under a race and kept pending when they would overpay, three waiting claims at most, refunds and account removal; HMO transmittals sent, posted with withholding, part paid, refused, bill-refused and closed, claim holds, withholding at today's rates; BIR serials in order under a race, a new range's start and end, a new prefix past what was printed). The unit tests for payments, PayMongo, the webhook, the front desk, the catch-up and reminder pushes now mock the data layer; the HMO unit test keeps only the pure rules.
  - **Check on the copied data:** all 1,533 local invoices count the same; the 40 newest of each clinic read the same through Postgres (number, status, totals, patient, visit, items, discounts, payments, claims, insurance, PhilHealth); open balances, HMO transmittals, payment accounts and 90-day service usage match. The local copy has no BIR serials and no payment accounts, so those paths are covered by the integration tests only.
  - **Still on Mongo:** reports (`reports/*`, daily and periodic reports, staff performance), the patient app (`me/invoices*`, `me/notifications`), and platform (compliance export, data retention, patient erasure) move with their slices. The Service catalog and Membership moved with the inventory slice. The patient app's pay link reads the invoice from Mongo and the accounts from Postgres until `me/*` moves.

- **Inventory, medicines, services and memberships** (new `lib/data/inventory.ts`, `lib/data/medicines.ts`, `lib/data/services.ts`, `lib/data/memberships.ts`; `lib/inventory-movements.ts` is replaced by the inventory data file): the routes `inventory` (list, create, `[id]`, `[id]/movements`, `insights`), `medicines` and `[id]`, `medications/autocomplete` and `values`, `services` and `[id]`, `memberships` (list, enrol, `[id]`, `[id]/points`, `insights`), `prescriptions/[id]/dispense`, the stock parts of `rep-deliveries` and `[id]` (stock suggestions, the remembered item, receiving into stock), `invoices/form-context` (with its doctor list) and the membership in `invoices/patient-context`; `lib/inventory-stock.ts`, `lib/inventory.ts` (`computeInventoryStatus` moved here from the model), `lib/medicines-page.ts`, `lib/services-page.ts`, `lib/clinic-website.ts` (services and doctors), and the automations `inventory-alerts`, `expiry-monitoring`, `inventory-reordering`, `membership-expiry` and the price lookup in `invoice-generation`.
  - **Tests:** `__tests__/integration/inventory.int.test.ts` (16 tests: opening stock and status, SKU uniqueness, restock ledger, short and raced changes, two racing take-offs, expired stock off before a restock, the list page with value and use, insights, the medicine link and delete with its ledger, the stock a medicine draws from, alerts awaiting; medicine search and retire; service codes and retire; membership numbers, referral bonus, duplicate enrolment, points guards, tier discount, list filters, insights, expiry). The dispense unit test now checks the single transaction.
  - **Check on the copied data:** the local copy has 11 medicines and no services, stock items, ledger lines or memberships (in both Mongo and Postgres). The 11 medicines read the same, and the visit medicine suggestions (names for no search, "a" and "para", and the recent wordings) match over 5,169 visits. Stock, services and memberships are covered by the integration tests only.
  - **Still on Mongo:** `reports/inventory` (reports slice), the patient app's `me/membership` (patient app), and `lib/patient-erasure.ts` memberships (platform). `lib/dosage-calculator.ts` imports only the `IMedicine` type.
### Behavior changes in the billing port
- **Payments** are added in one transaction with the invoice row held (`FOR UPDATE`): the outstanding check, the new rows and the recomputed totals and status. Several payments land together or not at all; three at once on a ₱500 bill record one ₱300 payment (tested).
- **Visit invoices** hold an advisory lock on the visit, so auto-billing a visit closed twice at once makes one invoice.
- **Invoice edits** are refused with 409 when the invoice changed since it was read (`updated_at` to the millisecond), instead of the Mongo version check.
- **HMO transmittals:** making one locks the bills it claims; a remittance holds the transmittal with `FOR UPDATE NOWAIT` and answers 409 "Someone else is posting" when it is busy. The `postingSince` lease is gone (it is written as null). Payments a bill refuses (e.g. already paid at the desk) are reported and the rest still posts.
- **PhilHealth claim actions** update only while the claim is still in the status the screen read; otherwise 409 "This claim changed while you were saving".
- **Online pay:** a patient's "I've paid" claim is confirmed in one transaction with its payment, so a double click or an overpayment leaves nothing half done (the old code reset the claim to pending after a failure). Three waiting claims per invoice is checked with the invoice held. Checkouts kept per invoice stay at the latest 50.
- **Payment accounts:** one default per owner is kept by clearing the old default in the same transaction. Removing an account keeps past payments and claims without the account (`account_id` null) and drops its checkouts, because Postgres keeps the foreign keys that Mongo left dangling.
- **BIR serials:** one transaction holds the invoice and then the prefix's counter row; the `bir.lockAt` lease is gone (written as null). A used-up range draws nothing, so the counter is never handed back.
- **Service links:** an item's `serviceId` that isn't one of the clinic's services in Postgres is dropped when an invoice is written (as for medicine links). Receipt seals hash the item's service id, so a receipt sealed before cutover whose service is missing from Postgres would read as changed; none in the local copy.
- **Service usage** trims descriptions of spaces, tabs and line breaks (Mongo's `$trim` also trims other Unicode spaces).
- **Doctor stats:** invoice totals per provider are now summed in Postgres with the visits.

### Behavior changes in the inventory port
- **Stock changes run in one transaction** with the item held (`FOR UPDATE`): the guard (enough stock, or the count still matching), the change, the recomputed status and the ledger lines. A ledger line that can't be written now fails the change; Mongo logged and dropped it. Two take-offs that don't both fit let one through (tested).
- **Dispensing** takes the stock, records the dispense and writes the ledger lines in one transaction. A shortage, or another dispense landing first, rolls the whole thing back; the old code put the stock back by hand afterwards.
- **Status and alerts:** every write recomputes `status` as the model's hooks did, and an item moving into low-stock, out-of-stock or expired sends its alert after commit. The time-based move to "expired" still happens only on the next write, as before.
- **Removing a stock item** removes its ledger (ON DELETE CASCADE; Mongo left it orphaned), clears the stock link on rep delivery lines and drops the remembered stock choice for the next delivery.
- **Sorting** by name follows the database collation (case-insensitive) instead of Mongo's byte order, on the inventory list, medicines, services and the membership list.
- **Search** in medicines, services, inventory and the medication suggestions matches the text literally (ILIKE) instead of as a regular expression.
- **Medication suggestions** read past visits' medicines from Postgres (`visit_treatment_medications`).
- **Memberships:** enrolling with a referrer writes the new member, both bonuses, both history entries and the referral in one transaction. Points are recorded with the membership held, so the balance and the in-date check can't race. The membership number comes from the Postgres counter, seeded from the highest `MEM-` number. The PUT and POST responses carry the membership with its patient but no longer the whole history (the record page loads it). Expiry reminders go only to patients still registered with the clinic.
- **Price list and website doctors:** `invoices/form-context` and the clinic website read doctors from Postgres (active and on-leave for the form, active for the website).

### Behavior changes in the platform port
Ported: subscriptions and plan checks, platform invoices, sponsorships, platform settings and the console's clinic reads (`lib/data/subscriptions.ts`, `platform-invoices.ts`, `sponsorships.ts`, `platform-settings.ts`, `platform-console.ts`); API keys, webhooks and idempotency keys (`lib/data/developer.ts`); backups and install reset (`backups.ts`, `install-reset.ts`); audit list, export, insights, patient access and archives (`audit.ts`); data retention (`retention.ts`); patient erasure and the compliance export (`patient-erasure.ts`); the admin overview and settings page (`admin-overview.ts`).
- **Platform invoices** draw their serial in the same transaction as the invoice, so a failed write leaves no gap. Activating a paid order holds the order row, so two webhooks for one payment activate once. A sponsorship moves with its subscription in one transaction.
- **Billing contact:** the clinic's billing contact is its `admin` role; the `owner` role name no longer exists, so it is not matched. A subscription with no billing cycle reads as monthly.
- **Webhooks:** deleting an endpoint deletes its deliveries (ON DELETE CASCADE), instead of marking the pending ones failed. A failed send adds to the failure count and disables the endpoint at the limit in one statement, so parallel failures can't skip past it. A successful send clears the last error and status.
- **Idempotency keys:** an expired key is taken over in the same insert (`ON CONFLICT ... WHERE expires_at <= now`) rather than waiting for the Mongo TTL to delete it.
- **Backups** are format `3.0`: a JSON snapshot of the clinic's Postgres tables, read in one repeatable-read, read-only transaction and downloaded as gzipped JSON (no longer EJSON). Credential columns (password hashes, secrets, tokens; `content_hash` is kept) are left out, and reps appear with their public fields only. A test fails if a new table is not classified as clinic, child, shared or not backed up.
- **Install reset** truncates every table except `specializations` and `platform_settings`, in one transaction.
- **Audit archives** are written as JSON lines of camelCase rows (old archives stay EJSON). The archive record and the deletion of its entries happen in one transaction. Search in the audit list matches literally (ILIKE).
- **Retention status:** "to archive" for invoices counts only paid and refunded ones, the rule the job itself uses.
- **Patient erasure** runs on Postgres in one transaction per clinic, after the Cloudinary files are removed. Links whose foreign keys have no ON DELETE action are cleared before the deletes. A patient record that only this clinic used is deleted, or anonymized instead when the patient's eMCR account or a share link still points at it. A record shared with other clinics is left to them, and this clinic's records move to an anonymous stand-in. An anonymized record's birth date is set to 1900-01-01, because `date_of_birth` is NOT NULL.
- **Compliance export** reads the patient's documents from Postgres; the row caps went up to 100,000.
- **Admin overview** checks the database by pinging Postgres.
- **Compared with Mongo** on the local copy: subscriptions, invoices, settings and sponsorships matched (part A). Audit logs match per clinic (5 clinics, 19,167 entries), and so do the newest page and the refused-access count. There were no API keys, webhooks, idempotency keys, archives or backups to compare.

### Behavior changes in the messaging port
Ported: staff notifications, preferences, browser push subscriptions and clinic-to-patient messages (`lib/data/notifications.ts`); texts, the monthly SMS quota and SMS preferences (`sms.ts`); staff chat, the support chat and support broadcasts (`chat.ts`); support requests and platform announcements (`support.ts`). With them: `lib/notifications.ts`, `notify.ts`, `rep-notify.ts`, `sms.ts`, `sms-policy.ts`, `sms-preferences.ts`, `support.ts`, `support-chat.ts`, `patient-support.ts`, the support and announcement loaders in `lib/platform-console.ts`, the notification, push, chat, support, rep inbox and rep support routes, the Twilio status webhook, `broadcast`, `communications/{broadcast,bulk}` and `patients/[id]/messages`.
- **Migration `0001_user_inbox_cascade`:** deleting a user deletes their notifications, notification preferences and push subscriptions (ON DELETE CASCADE). Conversation members, messages and support requests keep their foreign keys: the user delete paths only remove never-used accounts or close a login that records still name.
- **Expired notifications** are deleted by the `notification-cleanup` cron (Mongo's TTL did it before); every read already skips them. The same cron deletes the SMS send log after 60 days, also a Mongo TTL before.
- **SMS quota:** the month's segments are reserved in one upsert that only adds while the total fits, so parallel sends can't pass the plan limit (tested with 12 at once against a limit of 8). A refund never takes the count below 0.
- **Chat:** starting a direct conversation or a support thread is one transaction, and two people starting the same one at once get the same row. Sending a staff message (message, preview, unread counts) is one transaction. Message times are written from JS at millisecond precision so a preview is matched back to its message by time, as before.
- **Support broadcasts** are delivered one transaction per clinic; a clinic removed later drops out of the broadcast's clinic list (FK cascade).
- **Support requests:** a reply is appended with its position, and the status, last activity and last author are set in the same transaction, with the request row locked, so replies written at once keep their order. A status change without a reply locks the row too. Queue search by subject and email matches literally (ILIKE); a reference like SR-3F9A2C matches the id's last six digits. In the queue, requests with no activity time sort last.
- **Announcements:** the named clinics are a join table, so a removed clinic drops off the announcement (shown before as "a removed clinic"). Read counts group the notifications on `metadata->>'announcementId'`, using the expression index.
- **Rep inbox** lists the rep's notifications from any clinic. `createNotification` returns `{ _id, id }` as strings.
- **Broadcast audience** (`communications/broadcast`): the city filter matches literally (ILIKE), and "has insurance" means a PhilHealth number or any other identifier on record.
- **Notification types** (`NotificationType`, `NotificationPriority`, `NotificationSenderKind`) now come from `lib/db/schema`.
- **Compared with Mongo** on the local copy: row counts match for all twelve messaging collections (512 notifications, 2 conversations, 26 messages, 1 support request; the SMS, preference, broadcast and announcement collections are empty locally), as do the support queue counts and first page.

### Behavior changes in the reports port
Ported: the BIR books, income, HMO claims, consultations and inventory reports, and both dashboards (`lib/data/reports.ts`; `app/api/reports/{bir,income,hmo-claims,consultations,inventory,dashboard,dashboard/role-based}`). `openReport` no longer returns a Mongo tenant id.
- **Clinic-local days** are grouped in SQL (`to_char(... at time zone tz)`), as `$dateToString` did.
- **HMO claims:** insurers are sorted by open claims, then amount.
- **Doctor dashboard, "My visits":** the diagnosis is the visit's first recorded diagnosis (the primary one first). Before it always read N/A, because the Mongo field it read no longer exists.
- A linked patient is shown only when they are a patient of the clinic.
- **Compared with Mongo** on the local copy: 150 checks over 6 clinics and the years 2025 and 2026 (income, payment methods, days, categories, dashboard methods, visits, appointments, stock, HMO). There were no differences.

### Behavior changes in the referrals port
Ported: referrals (`lib/data/referrals.ts`); with them, the referral routes (`referrals`, `[id]`, `[id]/letter`, `form-context`, `insights`), `referral-letter/[token]`, `lib/referral-helpers.ts` (`validateReferralRefs`), the referral audit names, `lib/referral-letter.ts` and the referral-letter seal loader in `lib/document-seal.ts`.
- **Responses keep the Mongo shape** (`_id`, `patient`, `referringDoctor`, `referringContact`, `feedback` and so on), with linked records filled in only when they belong to the clinic. Who left the feedback is never returned.
- **Codes:** a new clinic's referral counter starts from the highest `REF-` number on file, instead of the count of referrals.
- **Search** matches patients and doctors of the clinic in the same query, so it is no longer limited to the first 500 patients and 100 doctors that matched.
- **Seal:** issuing and verifying a referral letter load the referral the same way, so a patient who isn't linked to the clinic hashes the same on both sides. Before, verifying looked the patient up without checking the clinic.
- **Suggestions and destinations** keep the spelling of the earliest referral for a name, as Mongo's `$first` did in insertion order.
- **Not compared with Mongo:** the local copy has no referrals. `__tests__/integration/referrals.int.test.ts` covers the filters, search, paging, parties, codes, the status-checked update, the letter, the booking lookup, form context and insights.
- **Still on Mongo:** the patient app's `me/referrals*` (with the patient app) and `lib/automations/referral-followup.ts` (with automations).

### Behavior changes in the documents port
Ported: clinic documents and storage (`lib/data/documents.ts`), document requests on the staff side (`document-requests.ts`), clinical templates (`clinical-templates.ts`) and visit feedback (`surveys.ts`). With them: the `documents` routes (list, upload, detail, edit, delete, stream, download, view, insights, scan), `lib/document-file.ts`, `lib/storage-tracking.ts`, `lib/storage-optimization.ts`, the `document-requests` routes, `requested-documents/[token]`, `lib/document-request-pdf.ts`, the `medical_records` and `clinical_abstract` seal loaders, the `clinical-templates` routes, `feedback/[token]` and `lib/visit-feedback.ts`.
- **Answers never carry a document's file, storage details or OCR text.** The edit answer used to include the Cloudinary metadata; it now matches the list and detail answers.
- **Codes:** a new clinic's `DOC-` counter starts from the highest code on file, as before.
- **Deleting a document** wipes the file reference, OCR text and thumbnail and merges the Cloudinary details into `metadata` in one statement. A failed removal is retried by storage cleanup, which finds deleted rows with `metadata ? 'cloudinaryPublicId'` and no `fileRemovedAt`.
- **Search** matches patients of the clinic in the same query (no 200-patient limit) and tags by partial word.
- **Storage figures** are summed in SQL. The analytics no longer load every document and attachment row to count them.
- **Document requests:** releasing, declining and withdrawing move the request on only from the expected status, as before. The seal loaders fill in the patient and the deciding or writing user by name, like the other seals.
- **Clinical templates:** a duplicate phrase shortcut is caught by the partial unique index (`clinical_templates_tenant_owner_shortcut_uq`). An edit writes only the fields that changed, and an edit that changes nothing is not audited.
- **Visit feedback:** a racing second response is turned away by `ON CONFLICT DO NOTHING` on the visit.
- **Not compared with Mongo:** the local copy has no documents, requests, templates or surveys. The attachment byte totals were compared (48 checks, no differences). The integration tests cover the rest: `documents` (4), `document-requests` (3), `clinical-templates` (3) and `surveys` (1).
- **Still on Mongo:** the patient app's `me/documents*`, `me/document-requests*` and `me/feedback/pending`, and the document-expiry automation.

### Behavior changes in the staff reads port
Ported: the doctor overview, performance and roster figures (`appointmentsPerDoctorDay`, `doctorAppointmentStatusCounts` in `lib/data/doctor-stats.ts`), `messages/contacts` (`chatContacts`), `user/me`, `support/[id]/replies`, `insurance/verify` (`clinicPatientIdsAmong`), the app layout's header name, `lib/appointments-page.ts`, `lib/prescriptions-page.ts`, `lib/visits-page.ts`, `doctors/new`, `admin/audit-logs`, the platform broadcast and notify pages' clinic name, `lib/install-checks.ts` and the health checks. Dead `connectDB()` calls were removed from the doctor productivity routes, `pharmacies`, `queue/optimize`, the public phone-verification routes and `lib/doctors-page.ts`.
- **`/api/user/me`** answers with the user under `data` as well as `user`. The visit form and visit detail read `data.name`, so the attending doctor's name never showed there before; it does now. The answer carries id, name, email, clinic, status, last sign-in, created and the role name only.
- **Health checks** ping Postgres and report `postgres` (configured from `DATABASE_URL`) where they reported `mongodb`. Monitoring that reads `services.mongodb` needs updating at cutover.
- **Install wizard** checks `DATABASE_URL` (a `postgres://` or `postgresql://` URL), pings Postgres, and counts roles there to tell a reset database.
- **Doctor day counts:** appointments whose `doctor` names a user account rather than a doctor (9,581 of 9,666 locally, from older data) have no doctor in Postgres, as the data migration already does. Mongo counted them under that user's id, which no screen shows. Compared with Mongo on real doctors: 14 checks, no differences. Integration test: `staff-reads` (4).
- **Contacts search** matches the name text literally (`%` and `_` are not wildcards) and sorts by the database collation.
- **Still using `models/*` for constants and types only:** `ApiKey`, `WebhookEndpoint`, `DocumentRequest`, `DocumentSeal`, `PlatformInvoice`, `Tenant` (`app/lib/currency.ts`), `Medicine` (`lib/dosage-calculator.ts`); and `Types` from mongoose for id checks in `lib/api/tenant-session.ts`, `clinic-timezone`, `tenant-query`, `public-tenant`, `public-phone-proof`, `patient-family`, `plan-recommendations` and a few routes. Move these out before mongoose is removed.

### Behavior changes in the automations port
Ported: birthday greetings, health reminders, patient re-engagement, feedback requests, visit (treatment-plan) follow-ups, referral follow-ups and escalations, document expiry, broadcasts, and the daily, periodic and staff-performance reports, onto `lib/data/automations.ts`. Every automation except the two rep ones (`medrep-reminders`, `medrep-signup-cleanup`, moving with the rep app) now runs on Postgres; the rest only import `Types` from mongoose.
- **Selections run in one query each.** Re-engagement, health reminders and the last-visit broadcast used to load every visiting patient's id (`distinct`) and filter in memory; they now use `exists` / `not exists`.
- **Broadcast by condition** matches the text literally and case-insensitively in a listed condition or the medical history. `/api/broadcast` no longer regex-escapes it (the escaping only existed for the Mongo regex).
- **Feedback request claim:** one `update ... where not feedback_requested returning feedback_token` claims the visit and keeps an existing token.
- **Document expiry thresholds** are merged in SQL, sorted and kept once (as `$addToSet`).
- **Staff performance** shows the doctor's specialty. Mongo read `doctor.specialization`, which the Doctor model doesn't have, so every doctor showed "General". The doctor's login is the first one linked to the profile, as before.
- **Reports** are summed in SQL. The periodic report no longer loads the period's invoices and closed visits to add them up.
- **Compared with Mongo:** 204 checks (birthdays on 5 days, health reminders, re-engagement and last-visit broadcasts at 3 cutoffs, broadcast by condition, feedback and follow-up windows, daily figures on 5 days, periodic and per-doctor figures for 4 periods, document expiry), no differences once the 3 patients the copy rejects (open question 2) are left out. Integration test: `automations` (11).

### Behavior changes in the devices and share links port
Ported: mobile devices (`lib/data/devices.ts`) and health-summary share links (`lib/data/share-links.ts`). With them `lib/push-notifications.ts`, `lib/health-summary-share.ts`, `revokeAllPatientAccess`, the patient app's `me/devices` and `me/devices/preferences`, patient sign-out, and the rep app's `devices` and its sign-out. `PUSH_CATEGORIES` moved to `lib/push-categories.ts`.
- **Registering a device** runs in one transaction (revoke other owners, then upsert on the unique key). A token or app version left out keeps the stored one, as Mongoose did by dropping `undefined` from `$set`.
- **Push targets** are read as tokens in one query, with the category mute and the clinic scope in SQL.
- **Share links** now live only in Postgres. Before cutover, links made through Mongo are not seen (none locally).
- **Compared with Mongo:** the 3 local devices' push targets and preferences match; there are no local share links. Integration test: `devices` (4).

### Behavior changes in the patient app port
Ported: every `app/api/patients/me/*` route, patient booking (`app/api/patients/appointments/*`), `auth/self-qr.ts`, `lib/patient-family.ts`, `lib/patient-health-summary.ts`, `lib/health-summary-pdf.ts`, `lib/emcr/*`. Data: `lib/data/patient-app.ts` (RecordScope, `inScope`, `selectPaths`), `patient-app-records.ts`, `patient-app-account.ts`, `patient-app-schedule.ts`. The shared `_lib` helpers take and return string ids (`resolveTenantScope` replaces `resolveTenantFilter`/`tenantScopeFilter`; `ownedRecordContext` returns a `scope`, no Mongo `filter`). `legacy-queue.ts`, `legacy-waitlist.ts` and `lib/counters.ts` are deleted.
- **Pending feedback** is filtered in SQL (no survey yet, at most 5); before, 20 answered visits could hide a pending one.
- **Date-sorted lists** put undated records last and break ties by id, newest first. Vitals count only visits whose vitals are set.
- **Clinic names** fall back to "Clinic" instead of null.
- **Webhooks:** booking, patient cancel and reschedule call the appointment webhooks directly (no Mongoose hooks).
- **Cancel/reschedule notes** are appended inside the update. A reschedule applies only while the appointment is still active at the slot the patient saw; otherwise it is a no-op. A slot clash still answers 409.
- **Document requests:** codes from `lib/db/counters` (seeded from the highest existing code); a duplicate pending request is also caught by the unique index (409 ALREADY_PENDING). Read notification ids are updated in one locked transaction (deduplicated, last 500).
- **Appointments** with no stored modality read as `in-person` (column default). Booking's doctor list is ordered by creation.
- **Staff patient export** answers 400 for a 12-character id; self-QR doctor choices skip visits without a provider.
- **Compared with Mongo:** records 472 checks (2 expected: a dropped `request.clinicalIndication`, a filled-in `followUp.reminderSent` default), account 403 checks 0 diffs, scheduling 440 checks 0 diffs (after the modality default). Integration tests: `patient-app-records` (8), `patient-app-account` (6), `patient-app-schedule` (7), `patient-family` updated.

### Behavior changes in the rep app port
Ported: every `app/api/medical-representatives/*` route, `app/api/rep-visits/*`, `app/api/rep-deliveries/*`, `app/api/rep-access-requests/*`, `platform/referral-codes/[id]`, `lib/{rep-*,medrep-*,paymongo-apply,platform-reps,support}.ts`, the medrep automations. Data: `lib/data/rep-common.ts` (`RepOwner`, `ownedBy`, `repProfileWhere`), `lib/data/reps.ts` (profiles, teams, billing, sign-up, referral codes, access requests, AI usage), `lib/data/rep-field.ts` (visits, products, deliveries, stock links, dashboard). `RepSession` carries `owner` (plain ids) instead of `ownerFilter`. The rep sign-up no longer uses `models/staff-user-link`.
- **Deleting a product** named on a delivery answers 409 `PRODUCT_IN_DELIVERIES` (foreign key); otherwise its visit links and clinic stock choices go with it. Editing a product without dosage/strength clears them.
- **Deleting a team** clears members' `teamId` and pending invites first (Mongo left members pointing at a deleted team).
- **Unpaid sign-up cleanup** removes reps one transaction at a time; one still referenced elsewhere is logged and kept.
- **AI allowance:** a used-up month is a guarded upsert that changes nothing (callers still see `false`). The brief's stored time is ISO text.
- **Shapes:** string ids everywhere; a visit without products leaves `productIds` out; delivery lines have no `_id`; clinic history's next visit is `YYYY-MM-DD HH:mm` text. Clinic rep availability slots default `isAvailable: true`; clinic rep `notes` stays accepted and dropped (Mongo never stored it).
- **Compared with Mongo:** account 34 checks, field 49 checks, 0 diffs, but local rep data is thin (5 reps, 10 visits, no clinic-linked rep): the clinic-side reads and the platform reps console figures rest on the integration tests. Integration tests: `reps` (20), `rep-field` (17).

## Mongo cleanup (2026-12-14)
App code (`app`, `lib`, `components`) no longer imports mongoose, the mongodb driver or `models/*`; `__tests__/lib/no-mongo-imports.test.ts` fails if one comes back (only `lib/mongodb.ts`, the scripts' connection, is allowed).
- Constants and plain types moved out of the models into `lib/domain/*` (ApiKey, WebhookEndpoint, DocumentRequest, DocumentSeal, PlatformInvoice, Medicine, Tenant, Settings, Visit). `models/*` keep their own copies for the scripts.
- `Types.ObjectId` is gone: ids are lowercase hex strings; `IdLike` (`lib/db/ids.ts`) where a caller may still pass an object. `TenantSession.tenantObjectId` and `AutomationTenant.tenantObjectId` are removed (use `tenantId`); the Mongo filter helpers `tenantFilter`, `patientTenantFilter` and `lib/tenant-query.ts` are deleted.
- `lib/webhook-model-hooks.ts` keeps only the explicit webhook calls (the Mongoose hook attachers are gone, and models/Patient and models/Appointment no longer attach them); `mongoAttachmentBytes` is removed.
- `lib/env-validation.ts` requires `DATABASE_URL` (postgres:// or postgresql://); `MONGODB_URI` is optional. `.env.example` updated.
- `lib/counters.ts` moved to `models/counters.ts` (used only by the Membership and Referral models).
- Tests: model stubs and ObjectIds removed; `patient-record-fields` checks the patient whitelists against the Postgres doc builders.

## Scripts on Postgres (2026-12-14)
- **Setup and tenants:** `install:setup`/`install:reset`, `setup:admin`, `tenant:onboard` (medicines too), `seed:specializations`, `seed:medicines`, `db:reset*`/`db:stats`, `tenant:delete`.
  - `tenant:delete` runs in one transaction and finds what to delete from the foreign keys. The clinic row is kept inactive when retained platform invoices, orders or vouchers exist. Reps with their own login are detached.
  - `tenant:delete` removes Cloudinary files only after the commit, and against a local database only with `--with-files` (a local copy names the real clinics, so its "own" files are production uploads).
  - `db:reset:selective` also empties tables that point at the chosen ones (listed before confirming). `--all` and `install:reset` empty every table (install keeps specializations and platform settings).
- **Seeds and reviewer accounts:** `seed`, `db:create-demo-patient`, `db:create-review-rep` go through lib/data.
  - The seed's re-run wipes every row of the default clinic.
  - Staff get a preset password (`SEED_PASSWORD` or a printed one) instead of invites.
  - Codes come from the app's counters.
- **Backups and local dev:** `db:backup`/`db:backup:zip` write a pg_dump (`.dump`, or a `.zip` holding one). `db:restore <file> --confirm` runs a single-transaction pg_restore after you type the database name.
  - `db:local:refresh` copies prod's `DATABASE_URL` (or `--from`, or a dump file) into the local DB, scrubs it in SQL with a leak self-check, then runs `db:migrate`. `db:local:reset-password` resets one login or `--all`.
  - Docker is needed (the pg tools run in `clinic-postgres`).
  - `pnpm prod` accepts a `.env.prod.local` with only `DATABASE_URL`.
  - Refresh from the real prod source is untested.
- Test guard: `__tests__/scripts/operational-scripts-postgres.test.ts`.
- **Incident 2026-12-14:** a scratch-DB test of `tenant:delete` (clinic `kidz-klinika`) ran with the real Cloudinary keys from `.env.local` and deleted 2 Cloudinary files (folder/tag sweep; not identified). The `--with-files` guard above prevents a repeat.

## Still on Mongo
Only `scripts/`: the cutover copy (`scripts/pg-migrate`) and the Mongo fixes that must run on prod Mongo before it (`db:migrate:*`, `db:fix:*`, `db:mark-*`, `db:cleanup:notifications`, `storage:migrate-*`, `users:rotate-default-passwords`, Mongo `db:indexes`), plus `scripts/backup/backup.sh`/`restore.sh`. They, `models/*`, `lib/mongodb.ts` and the mongoose dependency go after the cutover copy. The incident runbooks in docs/knowledge-resources (restore after an incident, restore drill, production data migration) still describe Atlas and need a Neon rewrite.

## Next
- **All domains ported (2026-12-14):** web app, then the apps' APIs (devices and share links, the patient app, eMCR, the rep app).
- **After the cutover copy:** delete the Mongo-only scripts, `models/*`, `lib/mongodb.ts`, the Mongo docker service and the mongoose dependency.
- `user_permissions.permission_id` has no ON DELETE CASCADE (see the roles port).

## Audit fixes (2026-12-14)
- **Counters are copied.** `scripts/pg-migrate` had no transform for the Mongo `counters` collection. Most codes seed themselves from the highest code on file, but `hmo-batch`, `platform-sales-invoice:<prefix>` and a BIR range with an empty prefix don't: after cutover they would have drawn numbers already issued, hit their unique index and failed on every retry. `counterTransform` (transforms/platform.ts) copies every counter as is (the key names match `lib/db/counters` callers); a counter of a deleted clinic is skipped. Checked on a full local copy: 447/447, identical.
- **Online vouchers (PR #57 on main) ported.** New table `voucher_purchases` and `activation_codes.purchase_id` (batch and clinic now optional; `activation_codes_owner_chk` wants batch + clinic or a purchase): migration `drizzle/0002_online_voucher_purchases.sql`, run `pnpm db:migrate` everywhere. Copy: `voucherPurchaseTransform` (unpaid ones past Mongo's 30-day TTL are skipped) and `purchaseId` on activation codes. Data: `lib/data/voucher-purchases.ts` (paying writes the code and flips the purchase in one transaction holding the purchase row, so a webhook and the return page at once write one code). Ported: `lib/emcr/voucher-purchase.ts`, `lib/emcr/online-vouchers.ts`, online-code redemption in `lib/emcr/activation.ts`, the `emcr-voucher` purpose in `lib/paymongo-apply.ts`, `api/platform/vouchers/online/[id]`, the "online" history source in `api/platform/emcr-accounts`. `notification-cleanup` now deletes unpaid checkouts older than 30 days. `voucher_purchases` is in backups' NOT_BACKED_UP. Test: `__tests__/integration/voucher-purchases.int.test.ts` (6).
  - PR #57's database-free files (the `/voucher` pages, `api/emcr/vouchers/checkout`, the `/platform/vouchers/online` page and overview card, `components/voucher/*`, `OnlineVoucherActions`, `EmcrAccountLookup` labels, `/download`, terms, `lib/subdomain.ts`, the eMCR QR in `lib/prescription-document.ts`, the `IpadStoreRedirect` removal) were taken from main unchanged. main's tests are ported onto `lib/data/voucher-purchases` mocks: `__tests__/lib/emcr-voucher-purchase.test.ts` (10: apply, start, return page), `__tests__/api/platform-online-vouchers.test.ts` (9), and online redemption in `emcr-activation.test.ts` (+2). At commit time, merge `origin/main` keeping this branch's side for the ported files.
- **Other:** `InstallClient` asks for `DATABASE_URL` (PostgreSQL); CI builds with a Postgres placeholder URL and gains an `integration` job (Postgres 17 service, migration drift check, `pnpm test:int`); `scripts/pg-migrate` types `prepare()` from mongoose's bundled driver (tsc was failing on `mongodb`); removed the dead Mongo filters `HAS_ABNORMAL_EXPR` (lib/lab-results) and `directionFilter` (lib/referrals; `directionWhere` in lib/data/referrals is the SQL one).
- Not changed: `lib/inventory-stock.ts` still plans a stock change as a Mongo-style `$set`/`$inc` object that `lib/data/inventory.ts` translates; it works and is tested, a rewrite is optional.

## Bug and performance fixes (2026-12-15)
- **Expired rows are deleted.** `lib/data/expired-rows.ts` `deleteExpiredRows()` removes, in batches of 5,000, what Mongo's TTL indexes used to: expired `refresh_tokens`, `otp_challenges`, `platform_nonces`, `idempotency_keys`, `rep_app_signups`; `subscription_orders` still pending after 2 hours; `webhook_deliveries` after 30 days; `patient_messages` after 365 days. Runs daily in the `notification-cleanup` cron (no new cron entry). Reads already ignored these rows. Test: `expired-rows.int.test.ts`.
- **Timeouts.** `drizzle/0003_statement_timeouts.sql` sets database defaults: `statement_timeout` 30s, `idle_in_transaction_session_timeout` 60s, `lock_timeout` 10s (database-level, because Neon's pooler does not pass startup parameters). Scripts on the direct endpoint lift them with `PG_STATEMENT_TIMEOUT=0` (`lib/db/index.ts` sends it as a startup parameter); the cutover copy and both verify scripts set it themselves. `pg_dump`/`pg_restore` set 0 on their own.
- **Correlated subqueries.** Drizzle writes columns unqualified in the select list of a query with no join, so `${table.id}` inside a subquery there binds to the subquery's table. Fixed: the platform rep console's sponsorship payment count (always 0) and clinic name (`lib/data/reps.ts`); memberships' referral count written out in full (it worked only because `membership_referrals` has no `id`). WHERE positions are always qualified, so the other subqueries are fine.
- **Inline files not read for nothing.** `storageTotals` tests the `data:` prefix with `substr(url, 1, 5)` (reads only the first bytes of a TOASTed value) instead of LIKE, which loaded every inline file on every upload; about 40x faster on 300 MB of base64 locally. The document list, document detail and the patient app's document list no longer select `url`, `ocrText`, `metadata` (Mongo's list excluded them; the answers dropped them anyway): `documentColumnsWithoutFile`. The clinic and platform rep lists skip the rep photo (`profileImage` reads null; only the rep's own profile uses it).
- **Appointment list uses its index.** `appointments_tenant_date_time_idx` is now `(tenant_id, appointment_date NULLS FIRST, appointment_time NULLS FIRST)` (`drizzle/0004`), matching the staff list's Mongo order (undated first); the list now reads 50 index rows instead of sorting the whole clinic (9,664 locally). `unassignedUpcoming` orders `nulls first` to match (its date filter excludes nulls).
- **Audit log count capped** at 10,000 (`AUDIT_COUNT_CAP`): counts at most 10,001 matches, answers `pagination.capped`, the page shows "10,000+", and `page` is clamped to the cap so no request skips tens of thousands of rows. The table itself stays small: entries older than ~90 days are archived out.
- Checks: tsc clean; unit 185/1619; test:int 48/473; drizzle drift check clean. Run `pnpm db:migrate` (0003, 0004) wherever the DB already exists.


## Cutover runbook and maintenance mode (2026-12-15)
- **Runbook:** [docs/POSTGRES_CUTOVER.md](../POSTGRES_CUTOVER.md): decisions, one week before, two Neon rehearsals, the day-of timeline, opening, rollback, after-cutover cleanup, smoke test, maintenance reference.
- **Maintenance mode:** `lib/maintenance.ts`, checked first in `proxy.ts` (block `0.`). `MAINTENANCE_MODE=1` makes every request (pages, APIs, server actions, crons, webhooks) answer 503 with `Retry-After` and no-store. Pages get a self-contained notice; the rest get JSON `code: MAINTENANCE`. Bypass with `MAINTENANCE_BYPASS_TOKEN` (24+ chars), via `?maintenance_bypass=` (6 h root-domain cookie) or the `x-maintenance-bypass` header. Test: `__tests__/lib/proxy-maintenance.test.ts`. Both apps keep their sessions on 503 (only 401 ends a session).
- `proxy.ts` is identical on main apart from block `0.`, so the three maintenance files can ship to main ahead of the cutover (runbook 1.1).
- New package scripts `db:pg:copy`, `db:pg:verify`, `db:pg:verify-money` (for `pnpm prod <script>`). A dry copy locally rejects only the 3 known patients and 52 activation codes left by the local scrub.

## Second audit fixes (2026-12-15)
- **An interrupted copy no longer loses the foreign keys.** Before, a run that died midway left 0 of 310 keys, and the next copy and `verify` both passed. `copy.ts` now drops, saves (`copy_state.dropped_fks`) and truncates in one transaction, and the next run restores what is saved. A lost connection stops the copy instead of logging good rows as rejects. Tested by cutting the connection during a full local copy.
- **`verify.ts` is stricter:** rows in every table (children and join tables too, not only each collection's main table), every foreign key of the schema present, and rejected documents fail unless `--allow-rejects`.
- **Lab values keep their order:** `lab_results.results` is `json` (`drizzle/0005_lab_results_key_order.sql`). It must be applied before the production copy; a copy made into jsonb has already lost the order.
- **Staff side:**
  - Removing a never-used staff account also removes its personal permissions, chat memberships and support thread; anything else naming it answers 409 (it was a 500).
  - `addInvoicePayments` checks, on the locked invoice, that the account + reference isn't recorded yet and that a PhilHealth claim is still `filed`, so overlapping webhooks or clicks can't post twice. Confirming a patient's payment claim whose reference is already on the invoice answers 409; refuse the claim by hand.
  - `seatPatientOnce` seats a patient under an advisory lock; dispensing locks stock in id order.
  - JSON bodies are read with `readJson` (`lib/api/validate.ts`), which takes out NUL characters: Postgres refuses them.
- **Copy:** `isActive: false` users become `inactive`; rep visit links to deleted products are left out (Mongo's populate hid them).
- **Visits** list their prescriptions, labs, imaging and procedures in a fixed order (by id, so oldest first).
- **Patient pushes name the profile to open on the person's own devices too** (`data.profileId` = the record that device signed in as); `me/family` returns `recordIds` for self and each member.
