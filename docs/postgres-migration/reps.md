# Medical-rep domain notes

Schema: `lib/db/schema/reps.ts`. The rep app (eMedRoute, ../clinic-management-rep) only relies on `_id` strings, and those stay char(24).

## MedicalRepresentative → `medical_representatives`, `rep_tenants`, `medical_representative_payments`

**Structure:**
- `tenantIds[]` becomes the join table `rep_tenants (rep_id, tenant_id)`, with a composite PK and an index on `tenant_id`. Code `$addToSet`s and `$pull`s single ids (clinic add, access approval, referral link, visit approval, clinic remove), so those become `insert … on conflict do nothing` and `delete`.
- **The `(tenantIds, email)` unique index** was multikey and sparse. In Mongo it meant two things: no two reps in the same clinic could share an email, and reps with no clinics (empty array, key = null) could not share one either. The app goes further: every create, update and sign-up route checks `MedicalRepresentative.exists({ email })` across all clinics, and `POST /api/medical-representatives` links an existing rep to the clinic instead of making a second one. So the intent is one rep account per email, and the schema now has a global `medical_representatives_email_uq`. A per-clinic version would need a trigger, because the email and the tenant ids are in different tables.
- The other `tenantIds`-led indexes, `(tenantIds, company, status)`, `(tenantIds, status)` and `(tenantIds, createdAt -1)`, are split up: the tenant part is covered by `rep_tenants_tenant_idx`, and the rest stays on the rep table as `(company, status)`, `(status)` and `(created_at desc)`. Clinic lists become `join rep_tenants`.
- `subscription.*` becomes `subscription_*` columns, because `lib/rep-billing.ts` `$set`s them by dotted path and `rep-ai-route` and `subscription` select them. `subscription_plan` null means standard.
- `subscription.paymentHistory[]` becomes `medical_representative_payments`, ordered by `position`. The push is guarded by `'subscription.paymentHistory.paymentId': { $ne }`, so it is filtered. **New:** `unique (rep_id, payment_id)` replaces that guard. Apply a payment with `insert … on conflict do nothing`, then update the subscription columns only if a row was inserted.
- `teamInvite.*` becomes `team_invite_team_id`, `team_invite_invited_by` and `team_invite_invited_at`. It is queried by `'teamInvite.teamId'` (team routes) and `$unset` whole, which here means setting all three to null. There is a partial index on `team_invite_team_id`; it is an FK index, which Mongo didn't have.
- `performanceMetrics.*` becomes `performance_*` columns, because `lib/rep-visits.ts` `$inc`s them by a dynamic dotted path (`performanceMetrics.${outcome}Visits`). The data layer has to map the outcome to a column name.
- `availability`, `availabilityOverrides` and `internalNotes` are jsonb, because rep code replaces or excludes them whole (`[id]` PUT assigns `availability`; `availabilityOverrides` and `internalNotes` are never written for reps, only left out of projections). The doctor routes that `$push` `internalNotes` are on Doctor, not here.
- `products` (`[String]`) is `text[]`.
- `paymentAmount` is `numeric(12,2)`.

**Behavior to port:**
- **pre-save:** when `phone` changes on an existing rep and `phoneVerifiedAt` isn't set in the same write, clear `phone_verified_at`, so an unproven number can't sign in by SMS code. This goes in `lib/data/reps.ts` `updateRep`, and it applies to every writer (rep, clinic, admin).
- **post-save on create:** link an existing tenant-less user with the same email, or upsert the tenant-less `medical-representative` role and create the user. That user gets either the preset bcrypt hash (`$locals[INITIAL_PASSWORD_LOCAL]`, from the app sign-up) or invite credentials, and the invite email is sent unless `inviteDeferred` is set. Then set `user_id`. Errors are logged and swallowed. Port it as an explicit step in `createRep`, ideally in the same transaction.
- **select:false:** `activationTokenHash`.
- **Projections:** `HIDDEN_REP_FIELDS` / `PRIVATE_REP_FIELDS` (shared-rep.ts) and the rep-session projection leave out `internalNotes`, payment fields, `subscription` (incl. history), `teamInvite` and the activation fields. They will need explicit column lists.
- trim on first name, last name, phone, company, territory, title, products, `paymentMethod` and `paymentReference`. trim and lowercase on `email`. Email format is checked with `match /^\S+@\S+\.\S+$/`. `paymentAmount` must be at least 0 (now also a check). `availability.dayOfWeek` must be between 0 and 6 (app-side).
- `strictPopulate: false` has no equivalent and isn't needed.
- `[id]` PUT sets `representative.notes` and create passes `notes`, but `notes` isn't in the schema, so Mongoose drops it. No column was added; decide whether it should exist.

**Data copy:**
- **Email uniqueness:** before the copy, run an aggregate on `email`, lowercased and trimmed, to look for duplicates. Legacy reps created per clinic, before link-on-create, could share an email and would break `medical_representatives_email_uq`. Merge them (union their `tenantIds`, re-point visits, deliveries and referral codes) or keep the newest.
- `rep_tenants`: dedupe the ids in each array, and skip tenant ids that no longer exist (the FK would reject them). List the ones skipped.
- `paymentHistory` entries that share a `paymentId` would break the new unique constraint. Keep the first.
- `company` is required, but create writes `company || ''`, so expect empty strings, not nulls. `first_name`, `last_name`, `email`, `phone` and `company` are NOT NULL. Legacy docs that are missing one will fail; list them.
- `subscription.billingCycle` exists on every doc (Mongoose nested default), even for reps who never subscribed. It copies as is.
- **NOT NULL candidates:** `performance_*`, `subscription_billing_cycle`, `notifications_enabled` and `email_notifications` all have defaults, but older docs may not have them.
- `profileImage` is a base64 data URI of up to 2 MB, stored as text. Watch row size and TOAST; moving it to Cloudinary is a separate task.
- Stray fields the code reads but the schema lacks: `password` (in projections only) and `notes`. Check prod.

## MedicalRepresentativeVisit → `medical_representative_visits`, `medical_representative_visit_products`

**Structure:**
- `productIds[]` becomes the join table `medical_representative_visit_products (visit_id, product_id)` with a PK, an index on `product_id`, and a `position` column that keeps the rep's order. `populate('productIds')` becomes a join. In Mongo the field was `default: undefined`, so "absent" and "empty" were different; the API treats both as no products.
- `aiBrief` is one jsonb column, `{ brief: VisitBrief, generatedAt: ISO string }`, read and written whole by the brief route. It was `select: false`, and `CLINIC_HIDDEN_VISIT_FIELDS` also leaves it out.
- The text index `(tenantId, clinicName, clinicLocation, purpose)` is dropped. `// search: pg_trgm on clinic_name, clinic_location, purpose`.
- The partial index `(clinicId, date, status)` where clinicId exists becomes `WHERE clinic_id is not null`.
- **New:** a partial index on `linked_clinic_id`, because the clinics route filters `$or [clinicId $in, linkedClinicId $in]`.
- `tenant_id` is nullable, because reps are tenant-less and it is usually unset. `clinic_id` and `linked_clinic_id` are nullable by design.

**Behavior to port:**
- `clinicNote` maxlength 1000 is app-side.
- `CLINIC_HIDDEN_VISIT_FIELDS` (`-notes -reminderSentAt -tenantId -aiBrief`) becomes an explicit column list for the clinic's view.
- `performanceMetrics` `$inc` on the rep happens in `lib/rep-visits.ts` (see above).

**Data copy:**
- `aiBrief.generatedAt` changes from a Date to an ISO string inside jsonb.
- `duration` is an integer. Check for fractional values.
- Copy `productIds` into the join table with `position` = the array index. Dedupe ids, because the PK forbids a product appearing twice.
- **NOT NULL candidate:** `duration` (it has a default).

## RepTeam → `rep_teams`, `rep_team_managers`, `rep_team_payments`

**Structure:**
- `managerUserIds[]` becomes the join table `rep_team_managers (team_id, user_id)`, plus `position` (0 is the creator). Code checks membership with `isTeamManager` and `$pull`s on leave. The Mongo multikey index becomes `rep_team_managers_user_idx`.
- `subscription.*` becomes `subscription_*` columns, `$set` by dotted path in `applyTeamPayment`.
- `subscription.paymentHistory[]` becomes `rep_team_payments`. As with reps, `unique (team_id, payment_id)` replaces the `$ne` guard.

**Behavior to port:**
- trim on `name`, maxlength 200.
- "Members" aren't stored on the team; they are the reps with `team_id` = the team.
- `managerUserIds` was `required`. Port that as "a team has at least one manager" in the data layer: deleting the last manager should delete or hand over the team, as the team route does today.

**Data copy:**
- **NOT NULL candidates:** `subscription_seats` and `subscription_billing_cycle`.

## RepReferralCode → `rep_referral_codes`

**Structure:**
- Indexes carried over: `code` unique, `(rep_id, created_at desc)`, and `one_active_rep_code`, which becomes a partial unique index on `rep_id WHERE source = 'rep' and status = 'active'`.
- **New check constraint:** `code` matches `REFERRAL_CODE_PATTERN`, plus `max_uses >= 1` and `uses >= 0`.

**Behavior to port:** uppercase and trim on `code`. trim and maxlength 120 on `label`.

**Data copy:** a legacy code that breaks the pattern would be rejected. List any rejects.

## RepAiUsage → `rep_ai_usages`

**Structure:**
- `byFeature` is jsonb, NOT NULL, default `{}`. The model had `minimize: false`, so the empty object is kept.
- Unique `(user_id, month)`.
- `month` gets a format check.

**Behavior to port:**
- `$inc { actions, 'byFeature.<feature>' }` (lib/rep-ai-usage.ts) becomes an upsert, `insert … on conflict (user_id, month) do update`, with `by_feature = jsonb_set(by_feature, '{feature}', to_jsonb(coalesce((by_feature->>'feature')::int, 0) + 1))`. The refund path decrements the same way.

**Data copy:** token counts are integers. A rep would need more than 2^31 tokens in one month to overflow, which is unlikely, but switch to bigint if prod numbers come close.

## RepAppSignup → `rep_app_signups`

**Structure:**
- `fields` is jsonb, NOT NULL, read whole.
- `email` and `token_hash` are unique.
- **TTL:** the TTL index on `expiresAt` (`expireAfterSeconds: 0`) is dropped. `// TTL: delete where expires_at < now()`. The cleanup cron must also do this. Until it runs, routes must treat rows with `expires_at < now()` as gone.

**Behavior to port:**
- select:false on `emailCodeHash`.
- "Starting again replaces it", one per address, becomes an upsert on `email`.

**Data copy:** expired rows can be skipped.

## RepAccessRequest → `rep_access_requests`

**Structure:**
- `uniq_pending_rep_access` becomes a partial unique index on `(tenant_id, medical_representative_id) WHERE status = 'pending'`.
- **New:** an FK index on `medical_representative_id`.

**Behavior to port:** `message` maxlength 500 and `clinicNote` maxlength 1000.

## RepDelivery → `rep_deliveries`, `rep_delivery_lines`

**Structure:**
- `lines[]` becomes the child table `rep_delivery_lines`, ordered by `position`. Deliveries are filtered on `lines.productId`, and the index `(userId, lines.productId)` becomes `rep_delivery_lines_product_idx` joined back to `rep_deliveries.user_id`. `lines` was `required`, so the data layer should refuse a delivery with no lines.
- `packSize` is jsonb, never queried.
- Quantities are integers (the zod schemas use `.int()`). There are check constraints for each `min`.
- `tenant_id` is nullable: it is the rep's own tenant scope, usually unset.

**Behavior to port:** `note` and `clinicNote` maxlength 1000. `stockQuantity = receivedQuantity × unitsPerPack` is computed in the receive route.

## RepStockLink → `rep_stock_links`

**Structure:** unique `(tenant_id, product_id, delivery_unit)`. `product_id` and `inventory_item_id` keep `// FK→` markers.

**Behavior to port:** lowercase and trim on `deliveryUnit`. Without them the unique key splits ("Boxes" vs "boxes").
