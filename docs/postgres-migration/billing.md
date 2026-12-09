# Billing domain notes

Schema: `lib/db/schema/billing.ts`. It imports `tenants` and `users` from `./tenancy`, and `services` and `VAT_CLASSES` from `./inventory`. `PAYMENT_PROVIDERS` is imported relatively from `lib/payments/providers.ts`. All money is `numeric(12,2)`, and percentages are `numeric(5,2)`.

## Invoice (models/Invoice.ts) → `invoices` + 5 child tables

**Structure (one decision per nested field):**

| Mongo field | Became | Why |
|---|---|---|
| `items[]` (`_id:false`) | `invoice_items` (position) | `$unwind` + `$sum` by category (`app/api/reports/income`), by `items.serviceId` (`lib/services-page.ts`); projected per field (`app/api/patients/me/_lib/invoice-fields.ts`) |
| `discounts[]` | `invoice_discounts` (position) | totalled in reports/income (`$sum '$discounts.amount'`); `discounts.$[].idNumber` bulk-unset in scrub |
| `payments[]` | `invoice_payments` (position, keeps subdoc `_id`) | `$unwind` in reports/income, reports/dashboard, dashboard/role-based, invoices/insights, `lib/automations/daily-reports.ts`, `scripts/mark-invoices-paid.ts`; `'payments.$.refundedAt'` positional update (`lib/payments/invoice-pay.ts`); `'payments.referenceNo'` match (`lib/paymongo-apply.ts`); `$sum '$payments.amount'` (`lib/invoice-payments.ts`, patients/me/invoices); `populate('payments.processedBy')` |
| `payLinks[]` (`_id:false`) | `invoice_pay_links` | `$elemMatch { checkoutId, accountId }` (`lib/payments/invoice-pay.ts:276`) |
| `paymentClaims[]` | `invoice_payment_claims` (keeps subdoc `_id`) | `$elemMatch { _id, status }` + `'paymentClaims.$.…'` updates; API addresses claims by `_id` |
| `philhealth` | flattened `philhealth_*` | indexed `(status, servedOn)`; filtered/sorted/aggregated in `lib/philhealth-claims.ts`, `$set 'philhealth.status'` in `app/api/philhealth/claims/[id]` |
| `insurance` | flattened `insurance_*` | indexed `(status)`, `(hmo, batch)`; heavy use in `lib/hmo-claims.ts` (`$exists` on batch, `$set`/`$unset`), reports/hmo-claims |
| `bir` | flattened `bir_*` | unique `(tenant, serialNo)`, indexed `issuedAt`; `lib/bir-issue.ts` lock via `bir.lockAt`, regex over `bir.serialNo` |
| `taxBreakdown` | jsonb | set/unset whole, read whole (receipt, BIR report, `lib/hmo-claims.ts` reads `.vatAmount` in JS) |
| `billedTo` | jsonb | set whole by `lib/patient-erasure.ts`; only an `$exists` check on `billedTo.name` → `billed_to->>'name' is null` |
| `paymentRemindersSent[]` | jsonb `{level, sentAt}[]` | only `$push` and `'paymentRemindersSent.0': {$exists:false}` (→ `coalesce(jsonb_array_length(...),0)=0`); levels checked in JS |

- Child tables carry no `tenant_id`; reports join to `invoices` for tenant scope. Payment reports that filtered `payments.date` now filter `invoice_payments.date` (indexed) joined on `invoices.tenant_id`.
- Subdocument `_id`s that exist in Mongo (`payments`, `discounts`, `paymentClaims`, `remittances`) copy into `id`; `_id:false` arrays get fresh ids.
- Renames: `patient→patient_id`, `visit→visit_id`, `createdBy→created_by_id`, `professionalFeeDoctor→professional_fee_doctor_id`, `philhealth.caseRate→philhealth_case_rate_id`, `insurance.hmo→insurance_hmo_id`, `insurance.batch→insurance_batch_id`, `bir.issuedBy→bir_issued_by_id`, `payments.processedBy→processed_by_id`, `discounts.appliedBy→applied_by_id`, `paymentClaims.decidedBy→decided_by_id`.
- In-domain FKs added: `philhealth_case_rate_id→philhealth_case_rates`, `insurance_hmo_id→hmos`, `insurance_batch_id→hmo_claim_batches`, `invoice_items.service_id→services` (inventory), payment/payLink/claim `account_id→payment_accounts`. Cross-domain markers: `patient_id` (FK→patients), `visit_id` (FK→visits), `professional_fee_doctor_id` (FK→doctors).
- **`patient_id` FK caution:** `lib/patient-erasure.ts` deletes the Patient but keeps its invoices (BIR retention) with `patient` still set and `billedTo` snapshotted. A real FK to `patients` would block erasure. Either `ON DELETE SET NULL` (and make print paths use `billed_to`) or no FK. **Open question.**
- `invoice_items.quantity` is `numeric(12,3)` (decimal quantities are possible; default 1).
- Check `invoices_philhealth_required_chk`: when `philhealth_status` is set, `pin`, `case_rate_code` and `served_on` must be too (the subdoc's `required`). The subdoc's defaults (`relationship 'member'`, `status 'draft'`, amounts 0) are **not** DB defaults on the flattened columns — they would make every invoice look like a draft PhilHealth claim. Apply them in the data layer when a claim is attached.
- `insurance` was not `default: undefined`, so Mongoose stores `insurance: {}` on every invoice; flattened that is just all-null columns.

**Behavior to port:**
- No hooks/virtuals in the model. Logic lives in lib (`lib/invoice-totals.ts`, `lib/invoice-payments.ts`, `lib/bir-issue.ts`, `lib/hmo-claims.ts`, `lib/philhealth-claims.ts`, `lib/payments/invoice-pay.ts`).
- `payLinks` `$push` with `$slice: -50`: keep only the latest 50 pay links per invoice (delete older rows in the same transaction).
- `paymentClaims` maxlengths: referenceNo 100, payerName 150, note 500, reason 300. `professionalFee` min 0.
- `bir.lockAt` serial-allocation lock (`lib/bir-issue.ts`): conditional update `WHERE bir_serial_no IS NULL AND (bir_lock_at IS NULL OR bir_lock_at < now()-LOCK)`; could become `SELECT … FOR UPDATE` in a transaction.
- `lib/invoice-payments.ts` recomputes `totalPaid`/`outstandingBalance`/`status` in an aggregation-pipeline update (`$concatArrays` payments): becomes insert into `invoice_payments` + `UPDATE invoices SET total_paid = (SELECT round(sum(amount),2) …)` in one transaction.

**Data copy:**
- NOT NULL candidates: `tenant_id` (optional in Mongoose), `patient_id` (required, but see erasure), `invoice_number` (required, but the unique index is partial on `$type: 'string'`, implying legacy docs without it).
- Unique `(tenant_id, invoice_number)` and `(tenant_id, bir_serial_no)`: Postgres treats a null `tenant_id` as distinct; Mongo did not. Drizzle index builders can't do `NULLS NOT DISTINCT` with `WHERE`. Fine once `tenant_id` is NOT NULL; until then check prod for tenant-less invoices.
- `payments.amount`/`method` are required in the subschema; legacy payments with `method` outside the enum (or missing) fail the check. `payments.date` default now — copy missing as `invoices.created_at`.
- `discounts.amount` is nullable (schema has no `required`); `discounts.type` required + enum.
- Legacy `philhealth` subdocs missing `pin`/`caseRateCode`/`servedOn` would fail `invoices_philhealth_required_chk` — list rejects.
- Number fields stored as strings or with >2 decimals will be rounded by `numeric(12,2)`; values ≥ 10^10 overflow (unlikely).
- `paymentRemindersSent[].sentAt` becomes an ISO string inside jsonb.

## Hmo (models/Hmo.ts) → `hmos`

- Flat. Rates are `numeric(5,2)`; `paymentTermsDays` integer.
- Unique `{tenantId, name}` with collation strength 2 (case-insensitive) → unique index on `(tenant_id, lower(name))`. Data layer lookups by name must use `lower(name)` (e.g. `lib/hmo-claims.ts` matches providers with an `^\s*name\s*$/i` regex — becomes `lower(trim(insurance_provider)) = lower(name)`).
- **Port:** trim on name/code/contactName/email/phone/address; ranges `paymentTermsDays` 0–3650, both withholding rates 0–100.
- **Copy:** strength 2 is case-insensitive and accent-sensitive, like `lower()`, so existing rows should not collide. Check prod for names that differ only in non-ASCII case, since `lower()` handles those according to the DB collation.

## HmoClaimBatch (models/HmoClaimBatch.ts) → `hmo_claim_batches`, `hmo_claim_batch_claims`, `hmo_claim_batch_remittances`

- `claims[]` → child table (regex search on `claims.patientName/invoiceNumber/loaNumber`, totalled, filtered by `invoice`). `_id:false` → new ids. `invoice→invoice_id` FK to `invoices`.
- `remittances[]` → child table (`$unwind '$remittances'` in `lib/hmo-claims.ts` payer stats). Keeps subdoc `_id`.
- `hmo→hmo_id` FK, `createdBy→created_by_id`, `recordedBy→recorded_by_id`.
- **Port:** `lib/hmo-claims.ts` loads the batch, mutates `claims` in memory (`push`, `filter`, `markModified`) and saves; recomputes `totalClaimed = round(sum(amount))`. In Postgres: insert/delete claim rows + `UPDATE … total_claimed = (SELECT sum …)` in a transaction. Deleting the last claim deletes the batch. `postingSince` is a posting lock (`takeForPosting`) — conditional update or row lock.
- Uniqueness of `(batch_id, invoice_id)` is enforced in code only (`!batch.claims.some(...)`); a unique index is a candidate, not added (Mongo had none).
- **Copy:** claim lines whose `invoice` no longer exists would fail the FK — list them.

## PhilhealthCaseRate (models/PhilhealthCaseRate.ts) → `philhealth_case_rates`

- Flat. Unique `(tenant_id, code)`.
- **Port:** `code` trim + uppercase; `description` trim; `amount`, `hciShare`, `pfShare` min 0.

## PaymentAccount (models/PaymentAccount.ts) → `payment_accounts`

- `manual` → jsonb (`accountName`, `number`, `bankName`, `instructions`), **except** `manual.qrImage` → its own column `manual_qr_image`, because it is `select: false` and a large data URL.
- `select: false`: `secret_key_enc`, `webhook_secret_enc`, `manual_qr_image`. Data layer: default column list excludes them; `withSecrets` variant for `lib/payments/accounts.ts` / payment-accounts route (which `select('+…')`). Re-nest `manual.qrImage` when shaping the API object (`toPublic` reads `o.manual.qrImage`).
- Partial unique "one default per owner" split in two: `(tenant_id, owner_type) WHERE is_default AND doctor_id IS NULL` and `(tenant_id, owner_type, doctor_id) WHERE is_default AND doctor_id IS NOT NULL` — Postgres would otherwise let a clinic have many defaults (null doctor ids are distinct).
- `provider` enum from `PAYMENT_PROVIDERS`; the CHECK lists the same 5 values literally — keep in sync.
- **Port:** trim + maxlength on label (100), publicKey (200), manual.accountName (150), number (60), bankName (100), instructions (500).

## SubscriptionOrder (models/SubscriptionOrder.ts, Mongo collection `paypalorders`) → `subscription_orders`

- Flat. Copy source is the **`paypalorders`** collection.
- TTL index `{createdAt:1}, expireAfterSeconds 7200, partialFilterExpression {status:'pending'}` → dropped; kept as a partial b-tree on `created_at WHERE status='pending'` for the cleanup cron: `// TTL: delete where status = 'pending' and created_at < now() - interval '2 hours'`. Only abandoned pending orders expire; completed/failed are kept.
- `gatewayId` sparse index → partial index `WHERE gateway_id IS NOT NULL`.
- `sponsorship_id` FK → `clinic_sponsorships` (in-domain).
- **Port:** `months` 1–12.
- **Copy:** pre-provider-field (PayPal-era) orders have no `provider`; it stays nullable (default `paymongo` only for new rows). Legacy statuses outside the 4 values fail the check.

## PlatformInvoice (models/PlatformInvoice.ts) → `platform_invoices`

- `seller` (Mixed, `BillingIssuer` from `lib/platform-config-schema.ts`) and `buyer` (Mixed, `PlatformInvoiceBuyer`) → jsonb snapshots.
- `order_id` matches `subscription_orders.order_id` by value (string); not an FK. Only pending orders are TTL-deleted and invoices are made for paid orders, so an FK on `order_id` is possible later if prod has no orphans.
- Unique `order_id`; unique `serial_no WHERE serial_no IS NOT NULL` (Mongo partial on `$type: 'string'`).
- **Port:** `lockAt` serial-allocation lock, like invoices' `bir.lockAt`. Never deleted; cancelled keeps the serial.

## ClinicSponsorship (models/ClinicSponsorship.ts) → `clinic_sponsorships`, `clinic_sponsorship_payments`

- `payments[]` (`_id:false`) → child table: `'payments.orderId': {$ne}` idempotency guard (`lib/clinic-sponsorship.ts:397`) and `$elemMatch` + `'payments.$.refundedAt'` (`lib/subscription.ts:291`).
- `repId` → `// FK→medical_representatives`; `repUserId`, `initiatedByUserId`, `respondedBy→responded_by_id` FK users.
- `one_open_per_clinic` → unique `(tenant_id) WHERE status IN ('pending','accepted')`.
- **Port:** the `$ne` guard becomes `INSERT … WHERE NOT EXISTS (SELECT 1 FROM clinic_sponsorship_payments WHERE sponsorship_id=$1 AND order_id=$2)` (or add a unique `(sponsorship_id, order_id)` — candidate, Mongo had none). `message` trim + maxlength 500.
- **Copy:** `tenants.sponsor_sponsorship_id`, `tenant_payments.sponsorship_id` and `subscription_orders.sponsorship_id` point here.
