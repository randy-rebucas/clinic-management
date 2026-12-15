# Clinical domain notes

Schema: `lib/db/schema/clinical.ts`.

General rules for every model here:
- Refs are renamed `<field>_id` (TS key `<field>Id`), as `users.role` became `role_id`: `patient` becomes `patient_id`, `createdBy` becomes `created_by_id`, and so on. Fields that already end in `Id` keep their name.
- `tenant_id` is nullable on Appointment, Visit, Queue, Prescription, LabResult, Imaging, Procedure, Referral, Document and DocumentSeal, because Mongoose declared it optional. All of them are **NOT NULL candidates**: every route sets it, so check prod for rows without it.
- Status and boolean fields that have a Mongoose default are `NOT NULL DEFAULT …`. Mongoose filled defaults in on read, so stored documents can still be missing the field. The copy step has to write the default when the field is missing.
- Embedded Attachments (`models/Attachment.ts`) become child tables only where code updates or queries them: `visit_attachments` and `lab_result_attachments`, which use `attachmentColumns()`. The row `id` is the subdocument `_id`, which `/files/[fileId]` looks up. Everywhere else they are jsonb (`AttachmentJson[]`).
- Unique indexes on `(tenant_id, code)` are partial (`WHERE code IS NOT NULL`). Postgres treats a null tenant as distinct, where Mongo treated null as a value. This only matters for tenant-less rows.

## Appointment → `appointments`

**Structure:**
- `teleconsult.roomName` is flattened to `teleconsult_room_name`, because it is written by dotted update (`app/api/appointments/[id]/route.ts`).
- `queueId`, `recurringParentId` and `waitlistFilledBy` (now `waitlist_filled_by_id`) get within-domain FKs. The last two point back at `appointments`.
- `appointmentDate` stays a timestamptz, as stored. `recurringOccurrenceDate` (a clinic-local `yyyy-MM-dd` string) becomes `date` (mode `string`).
- `uniq_active_doctor_slot` is ported as the partial unique index `appointments_active_doctor_slot_uq`.

**Behavior to port:**
- **Virtuals** (all three are included in toJSON/toObject, so API consumers may rely on them):
  - `computedScheduledAt` = `scheduledAt`, or else `appointmentDate` + `appointmentTime` (server-local `setHours`).
  - `computedDate` = `appointmentDate`, or else `scheduledAt` truncated to midnight.
  - `computedTime` = `appointmentTime`, or else `scheduledAt` as HH:mm.
- **pre('validate'):** when `modality = 'teleconsult'` and there is no room name, set `teleconsult_room_name = newRoomName()` (`lib/teleconsult.ts`).
- **pre('save'):** requires either (`appointmentDate` + `appointmentTime`) or `scheduledAt`, and either `doctor` or `provider`. These could become check constraints later, but legacy rows may violate them.
- **Webhook hooks** (`attachAppointmentWebhookHooks` in `lib/webhook-model-hooks.ts`):
  - On save: `onAppointmentCreated` for new rows, and `onAppointmentStatusChanged` with the previous status when `status` changed.
  - On `findOneAndUpdate`, `updateOne` and `updateMany` that set a status: read the matching rows whose status differs first (capped at `MAX_BULK_STATUS_EVENTS`), then emit `onAppointmentStatusChanged`.
  - In Postgres, the data layer should use `UPDATE … RETURNING` with the old status (a CTE) and emit after commit.
- **Validators:** `duration` must be between 15 and 240 (app-side).
- **trim** on `appointmentCode`, `appointmentTime`, `room`, `teleconsult.roomName` and `reason`.
- **Generated codes:** `appointmentCode` comes from `nextSequence(tenant, …)` in `lib/appointment-booking.ts`, and walk-in queue numbers from the `walkin:<yyyy-MM-dd>` counter. Both are allocated in lib, not in the model.

**Data copy:**
- Rows can have neither scheduling format, or neither doctor nor provider (the pre-save hook did not run on `updateOne`).
- `recurringOccurrenceDate` values that are not valid dates fail the `date` cast.
- If duplicate active doctor slots exist (from before the index), the unique index rejects them.

## Visit → `visits`, `visit_diagnoses`, `visit_treatment_medications`, `visit_attachments`, `visit_prescriptions`, `visit_lab_results`, `visit_imaging`, `visit_procedures`

**Structure:**
- **Child tables:**
  - `diagnoses[]` → `visit_diagnoses`, because code filters on `'diagnoses.code'` (`app/api/visits/route.ts`) and `$unwind`s it (`visits/insights`).
  - `treatmentPlan.medications[]` → `visit_treatment_medications`, because `medications/autocomplete` and `medications/values` `$unwind` it and match on `.name`.
  - `attachments[]` → `visit_attachments`, because it is `$push`-ed, looked up with `$elemMatch` by `_id`, and totalled in `lib/storage-tracking.ts`.
- **Flattened:** `treatmentPlan.followUp` → `treatment_plan_follow_up_{date,instructions,reminder_sent}`, because `lib/automations/visit-followup.ts` scans and sets it, and Mongo indexed it.
- **jsonb:** `treatmentPlan.procedures`, `treatmentPlan.lifestyle`, `vitals`, `physicalExam`, `soapNotes` and `digitalSignature`, because they are read whole.
- **Join tables:** `prescriptions` / `labsOrdered` / `imagingOrdered` / `proceduresPerformed` (`[ObjectId]`) → `visit_prescriptions` / `visit_lab_results` / `visit_imaging` / `visit_procedures`. `labsOrdered` is `$addToSet`-ed in `app/api/lab-results/route.ts`. Order is not kept. Note that prescriptions, lab_results, imaging and procedures also carry their own `visit_id`, so the join tables may be redundant (open question).
- **New index:** `visit_diagnoses_code_idx` replaces Mongo's unindexed multikey scan on `diagnoses.code`.

**Behavior to port:**
- **pre('validate'):** if `digitalSignature` has none of providerName, providerId and signatureData, drop it. If it has some, all three are required.
- `digitalSignature.signedAt` defaulted to `Date.now` inside the subdocument. Set it in the data layer.
- **Generated codes:** there is no hook in the model. `visitCode` is allocated by the routes and automations (`lib/automations/*`, visit create route).

**Data copy:**
- `visitCode` was required, but the partial unique index suggests some rows lack it: **NOT NULL candidate**.
- `diagnoses`, `treatmentPlan.medications` and `attachments` are copied with `position` = array index.
- Attachment `_id` becomes `id`. Attachment `tenantId` / `uploadedBy` may point at missing rows (FK failure).
- Treatment medication `quantity` is double precision, because legacy values may be fractional.
- Join tables: refs to deleted prescriptions, labs or imaging fail their FK, so filter out orphans.

## Queue → `queues`

**Structure:**
- `vitals` (Mixed) is jsonb, typed as `IVital`.
- `room` → `room_id` (FK→rooms) and `doctor` → `doctor_id` (FK→doctors).
- `uniq_tenant_doctor_in_consult` is ported as a partial unique index.

**Behavior to port:**
- **pre('validate'):** if there is no `queueNumber` and there is a `tenantId`, generate it with `nextQueueNumber(tenant, queueType, tz)` (`lib/queue-number.ts`, which uses `nextSequence` and the clinic-local day). This is only a fallback, because routes normally allocate the number.
- **pre('save'):** when `status = 'completed'` and both `startedAt` and `completedAt` are set, `consultationDuration` = round((completed − started) / 60 000).

**Data copy:**
- `patientName` was required: **NOT NULL candidate**.
- `vitals` is Mixed, so it may contain strings for numeric fields. It is copied as-is.

## Prescription → `prescriptions`, `prescription_medications`, `prescription_dispenses`

**Structure:**
- **Child tables:**
  - `medications[]` → `prescription_medications`, because it is `$unwind`-ed and counted in `prescriptions/insights` and `lib/medicines-page.ts`, filtered on `medications.name` in `prescriptions/route.ts`, and dispensing counts per medication. `position` equals the `medicationIndex` that dispense items refer to, so it must be preserved exactly.
  - `pharmacyDispenses[]` → `prescription_dispenses`. The dispense route `$push`es with a `pharmacyDispenses.<N> $exists:false` guard. The unique `(prescription_id, position)` gives the same optimistic-concurrency check: insert at position N, and a conflict means someone else got there first.
- **jsonb:** dispense `items` (`{medicationIndex, quantity}[]`, absent on legacy rows) stays jsonb, because it is read whole by `lib/prescription-dispense.ts`. `digitalSignature`, `copies` and `drugInteractions` are jsonb too, because they are replaced whole.
- **Arrays:** `expiryWarningsSent` and `refillRemindersSent` are `int[]`. Automations `$addToSet` into them; use `array(select distinct unnest(...))` or `array_append` with a guard.

**Behavior to port:**
- `drugInteractions[].checkedAt` defaults to now (set in the route).
- `copies.patientCopy.digitalCopySent` defaults to false.
- **Generated codes:** `prescriptionCode` is allocated in routes and automations (`prescription-from-visit`).

**Data copy:**
- `prescriptionCode` was required: **NOT NULL candidate**.
- Medication `quantity` and dispense `quantityDispensed` are double precision, in case of fractional legacy values.
- `pharmacyDispenseId` is a legacy single dispense id and is copied as-is.

## LabResult → `lab_results`, `lab_result_attachments`

**Structure:**
- **Flattened:**
  - `request.*` → `request_*`, because `request.testType` and `request.urgency` are filtered, regex-searched, projected and aggregated.
  - `thirdPartyLab.*` → `third_party_*`, because the webhook filters on `externalRequestId`, `status` and `labCode`. Key mapping: `labName` → `thirdPartyLabName`, `labId` → `thirdPartyLabId`, `labCode` → `thirdPartyLabCode`, and the others become `thirdParty<Field>`.
- **json:** `results` (Mixed) is `json`, not `jsonb`: jsonb sorts the keys, and the order the lab entered is the order the values are shown in.
- **jsonb:** `referenceRanges` (Mixed) and `abnormalFlags` (a Map of String) are jsonb; they are looked up by name.
- **Child table:** `attachments[]` → `lab_result_attachments`, because it is pushed, looked up by `_id` with `$elemMatch`, and totalled for storage.
- `orderCode` is shared by the tests of one order and keeps its partial non-unique index `(tenant_id, order_code)`. Tests keep their own unique `request_code`. Grouping logic: `scripts/migrate-lab-order-codes.ts`, which must have been run on prod before the copy, or orderCode will be null on old rows.

**Behavior to port:**
- **Defaults inside subdocuments:**
  - `request.urgency` defaults to `routine` and `request.fastingRequired` to `false`. These are column defaults, because every row has a request.
  - `thirdPartyLab.integrationType` defaults to `manual` and `.status` to `pending`, but only when a third-party lab is set. They are not column defaults, so the data layer must apply them.
  - `labName` is required when any `third_party_*` field is set.
- `thirdPartyLab.apiKey` is always excluded from reads (`select('-thirdPartyLab.apiKey')`). Treat it like `select: false`.
- `attachments.url` is excluded from most reads.
- **trim** on `requestCode` and `orderCode`.
- **Generated codes:** `requestCode` comes from `nextSequence(tid, 'labRequest')` in `lib/lab-result-schema.ts`.
- The model's dev-only `deleteModel` re-register hack is not needed.

**Data copy:**
- `request.testType` was required: **NOT NULL candidate** (`request_test_type`).
- `abnormalFlags` is stored as a BSON object (Map), so convert it to a plain object.
- `results` and `referenceRanges` may hold numbers or strings, and are copied as-is.

## Imaging → `imaging`

**Structure:**
- The table name is kept singular, because "imaging" is uncountable (open question).
- `images[]` is jsonb, because it is only replaced whole (erasure sets it to `[]`) and never queried.

**Data copy:** none expected.

## Procedure → `procedures`

**Structure:** `attachments[]` is jsonb, because it is never queried or pushed.

**Data copy:** none expected.

## Referral → `referrals`

**Structure:**
- **Flattened:**
  - `referringContact` → `referring_contact_{name,phone,email}`, because `referringContact.name` is regex-searched in `app/api/referrals/route.ts` and `lib/referrals.ts`.
  - `feedback` → `feedback_{rating,comments,submitted_by_id,submitted_at}`, because `feedback.submittedBy` is indexed.
- `medications` becomes `text[]`. `attachments[]` is jsonb, because it is never queried.

**Behavior to port:**
- **pre('validate'):** if `referringContact.name` is blank, clear the whole contact (null all three columns).
- **pre('save'):** if there is no `referralCode`, generate it with `nextSequence(tenant ?? null, 'referral', countDocuments)` and `formatCode('REF', seq)`. This is a fallback; the route does it too.
- **Validators:** `feedback.rating` must be between 1 and 5.
- **trim** on `referringClinic`, `referringContact.*`, `receivingClinic` and `specialty`.
- `attachments[].uploadDate` defaults to now.

**Data copy:**
- `referralCode` may be missing on old rows: **NOT NULL candidate**.
- `feedback.rating` may be outside 1–5. There is no DB check, so the copy just records it.

## Document → `documents`

**Structure:**
- **Flattened:** `medicalCertificate` → `medical_certificate_*`, because `medicalCertificate.validUntil` is filtered in `app/api/documents/route.ts`.
- **jsonb:**
  - `referral`, `imaging` and `labResultMetadata` are jsonb, because they are read whole.
  - `metadata` (Mixed) is jsonb. `lib/document-file.ts` filters on `metadata.cloudinaryPublicId` (exists) and `metadata.fileRemovedAt` (not exists), and `$set`s `metadata.cloudinary*` keys. Port these as `metadata ? 'cloudinaryPublicId'` and `jsonb_set` / `||`. There is no index; add an expression index if that query gets slow.
- **Arrays:** `tags` becomes `text[]` with a GIN index, replacing Mongo's `{tenantId, tags}` multikey index. `expiryAlertsSent` becomes `int[]` (`$addToSet` in `lib/automations/document-expiry-tracking.ts`).
- **Text index:** Mongo's text index on (title, description, ocrText) is dropped. Use pg_trgm on title, description and ocr_text.
- `invoice` → `invoice_id` (FK→invoices).

**Behavior to port:**
- **pre('save'):** if there is no `documentCode`, set it to `DOC-<Date.now()>-<6 random base36 uppercase>`. The upload route allocates its own with `nextSequence` (`app/api/documents/route.ts`).
- `medicalCertificate.issueDate` is required when a medical certificate is present. This was enforced by the subschema; port it as a data-layer check.
- **trim** on `title`, `description`, `tags`, `referral.referringDoctor/referringClinic`, `imaging.modality/bodyPart/radiologist`, `medicalCertificate.purpose` and `labResultMetadata.testType/labName`.

**Data copy:**
- `documentCode` and `uploadedBy` were required: **NOT NULL candidates**.
- `size` is an integer (bytes, under 2 GB). Non-integer or missing sizes need coercion, because the column is NOT NULL.
- `url` may hold large base64 data URLs; Postgres TOASTs them, and they stay inline until Cloudinary is used.

## DocumentRequest → `document_requests`

**Structure:**
- `abstract` is jsonb (`ClinicalAbstract`).
- `periodFrom` and `periodTo` (`yyyy-MM-dd` strings) become `date` (mode `string`).
- All required fields are NOT NULL, because the model is recent and required them from the start.
- The `uniq_pending_document_request` index is ported as a partial unique index `WHERE status = 'pending'`.

**Behavior to port:**
- **trim** on `purposeNote`, `decisionNote` and each `abstract` field.
- **Generated codes:** `requestCode` comes from `nextSequence` in `app/api/patients/me/document-requests/route.ts`.

**Data copy:** `period_*` strings that are not valid dates fail the cast.

## DocumentSeal → `document_seals`

**Structure:**
- `documentId` is polymorphic (its target depends on `document_type`), so it has no FK.
- `serial` is globally unique.

**Behavior to port:**
- `printNumber` is allocated from the `seal:<type>:<id>` counter in `lib/document-seal.ts`.
- HMAC signing happens in lib.

**Data copy:** none expected.

## ClinicalTemplate → `clinical_templates`

**Structure:**
- `visit` (including the `physicalExam` Map and `diagnoses[]`) and `medications[]` are jsonb, because they are read and written whole.
- The phrase-shortcut unique index is partial: `WHERE kind = 'phrase' AND shortcut IS NOT NULL`.

**Behavior to port:**
- `maxlength`: `name` and `specialty` up to 80, `shortcut` up to 20, `text` up to 4000.
- `medications[].quantity` must be at least 0.
- **trim** on `name`, `specialty`, `shortcut` and each medication string field. **lowercase** on `shortcut`.

**Data copy:** `visit.physicalExam` is a BSON Map, so convert it to a plain object.

## Open questions
1. Are the `visit_*` join tables wanted, given that prescriptions, lab_results, imaging and procedures each already have `visit_id`? The Mongo arrays may hold ids whose `visit` field differs or is empty. Compare them in prod before deciding.
2. Should the `imaging` table name stay singular? (Convention: plural.)
3. Should the `tenant_id` NOT NULL candidates be enforced after the copy (all 10 tables)?
4. Should `lab_results.third_party_external_request_id` get an index? The webhook looks it up and Mongo had no index.
