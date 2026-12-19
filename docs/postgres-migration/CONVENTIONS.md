# Postgres schema conventions (MongoDB → PostgreSQL migration)

Rules for turning `models/*.ts` (Mongoose) into `lib/db/schema/*.ts` (Drizzle). The reference
examples are `tenants`, `tenant_payments` and `users` in `lib/db/schema/tenancy.ts`.

## Files and names
- One file per domain in `lib/db/schema/`. `index.ts` re-exports them all.
- **Table name:** snake_case plural of the model name, e.g. `MedicalRepresentativeVisit` becomes `medical_representative_visits`.
- **Export name:** camelCase plural of the table, e.g. `medicalRepresentativeVisits`.
- **Column names:** always written out in snake_case, e.g. `text('display_name')`. The TS key stays the Mongoose field name (`displayName`) so code ports read naturally.
- **Child tables:** `<parent>_<thing>`, e.g. `invoice_items` and `invoice_payments`. They get `id: idPk()`, a `<parent>_id` FK with `onDelete: 'cascade'`, and a `position integer` column when array order matters.

## IDs
- **Primary key:** `id: idPk()` (char(24) ObjectId hex) from `lib/db/ids.ts`. The Mongo `_id` copies straight in.
- **Refs:** `idRef('<field>_id')`.
  - Within your domain file: add `.references(() => table.id)`.
  - Across domains: import from the other file only for `tenants` and `users` (`./tenancy`). For anything else, leave a marker comment `// FK→<table>`; the FKs are added in one pass afterwards. This avoids import cycles and lets the domains be written in parallel.
  - `onDelete`: default `no action`. Use `cascade` only for child tables and pure join tables.
- **Arrays of refs** (`[ObjectId]`) become a join table `<a>_<b>` with a composite primary key, both columns FK'd, and an index on the second column.
- **`tenantId`:** `tenantId: idRef('tenant_id').notNull().references(() => tenants.id)` when the Mongoose field is required. Leave it nullable when the model allows null, and say why in a comment.

## Types

| Mongoose | Drizzle |
|---|---|
| String | `text()`. Mongoose `trim` / `lowercase` are app-side: note them in the domain notes, don't add triggers. |
| String + enum | `text('x', { enum: [...] as const })` plus a `check()` constraint (`sql\`${t.x} in (...)\``) |
| Number (money) | `numeric('x', { precision: 12, scale: 2, mode: 'number' })` |
| Number (count, integer-like) | `integer()`. Use `doublePrecision()` for measurements such as vitals and lab values. |
| Boolean | `boolean()` |
| Date | `timestamp('x', { withTimezone: true })`. Use `date()` only if the model clearly stores a calendar date. |
| Mixed, Map, free-form object | `jsonb('x').$type<…>()`, reusing the model's TS type where there is one. Use `json` when the key order is shown to people: jsonb reorders keys. |
| `[String]` / `[Number]` | `text().array()` / `integer().array()` |
| `timestamps: true` | spread `...timestamps` from `./core` |

**Nested objects:**
- If code queries, sorts or indexes a field inside one (look at `Schema.index` and at `grep "'sub.field'"` in app/lib), flatten that field into prefixed columns, e.g. `subscription.status` becomes `subscription_status`.
- Otherwise the whole object is one `jsonb` column.

**Nested arrays:**
- Make them a **child table** if code updates them by position (`.$`, `$push`/`$pull` with match), filters on them (`$elemMatch`, `'arr.field'` queries), or totals them.
- Otherwise use `jsonb`.

**Defaults:** carry every `default:` over with `.default()`. For `Date.now` use `.defaultNow()`, and for functions use `$defaultFn`.

**required:** becomes `.notNull()`, but only when every existing document is sure to have the field. If in doubt (old data, the field was added later), leave it nullable and list it in the notes as "NOT NULL candidate".

## Indexes
- Carry over every `Schema.index` and every `index: true` / `unique: true`. Name them `<table>_<cols>_idx` or `_uq`.
- **Partial indexes:** `partialFilterExpression` becomes `.where(sql\`…\`)`. Sparse unique indexes become a unique index `WHERE col IS NOT NULL`.
- **Unique indexes over a nullable column** where Mongo treated null as a value (e.g. `users (tenant_id, email)` with tenant-less users) use `unique().nullsNotDistinct()`.
- **Text indexes** are dropped; add a comment `// search: pg_trgm on <cols>`.
- **TTL indexes** (`expireAfterSeconds`) are dropped; add a comment `// TTL: delete where <col> < now() - <interval>`. The cleanup cron does the deleting.
- Don't add indexes Mongo didn't have, except one on each FK column used in joins.

## Behavior that isn't schema
Don't port hooks, virtuals, statics or methods into the schema. List them in `docs/postgres-migration/<domain>.md` so Phase 3 can move them into `lib/data/<domain>.ts`:
- pre/post hooks
- virtuals
- validators beyond required/enum
- `select: false` fields
- trim/lowercase
- generated codes

## Domain notes file
`docs/postgres-migration/<domain>.md` has one section per model:
- the table(s) it became
- each structural decision (flattened vs jsonb vs child table) and its reason
- behaviors to port (above)
- data-copy concerns for Phase 2: legacy field names, mixed types, values that may break a constraint
