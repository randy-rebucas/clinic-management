# Messaging domain notes

Schema: `lib/db/schema/messaging.ts`.

## TTL cleanup (messaging tables)

Mongo TTL indexes are gone. The cleanup cron must run these deletes (see `platform.md` for the consolidated table across both domains).

| Table | Column | Delete when |
|---|---|---|
| `notifications` | `expires_at` | `expires_at < now()` (rows with null `expires_at` are kept) |
| `sms_messages` | `created_at` | `created_at < now() - interval '60 days'` |

Reads of `notifications` already filter on `expires_at`, because Mongo deletion lagged too, so a lagging cron is safe.

## Notification → `notifications`

**Structure:**
- `user` is renamed to `user_id`.
- `relatedEntity`, `sender` and `metadata` are jsonb. They are read whole: `sender.kind` and `sender.name` are projected but never filtered on.
- `metadata.announcementId` had a partial index (`announcement_reads`), and `lib/platform-console.ts` matches on it. It becomes an expression index on `(metadata->>'announcementId', read) WHERE metadata ? 'announcementId'`. Queries must use the same expression, for example `metadata->>'announcementId' = any($1)`.
- `tenant_id` is nullable, because it was optional in Mongoose.
- Every single-field `index: true` is kept (`user`, `type`, `priority`, `read`), along with the two compound indexes.

**Behavior to port:**
- `sender.name` has `maxlength` 200. Enforce it in the app.
- A missing `sender` means `'system'` (`lib/notification-kinds.ts`).

**Data copy:**
- `relatedEntity.id` and `sender.userId` are ObjectIds. Write them into jsonb as hex strings.
- `metadata` is Mixed and may hold ObjectIds or Dates. Write them as hex/ISO strings. `metadata.announcementId` must be a string, or the expression index won't match it.
- `priority` and `read` are nullable here. **NOT NULL candidates**: both have defaults, so every doc should have them.

## NotificationPreference → `notification_preferences`

**Structure:**
- `quietHours` is jsonb with the Mongoose defaults (`22:00`–`07:00`, Asia/Manila, disabled). `lib/notification-policy.ts` reads it whole.
- `user_id` is unique.

**Behavior to port:**
- The `HH:MM` check on `start`/`end` is already done when reading (`TIME_OF_DAY` in `lib/notification-policy.ts`).

**Data copy:**
- Mongoose fills subdocument defaults, so old docs may have a partial `quietHours`. The policy code tolerates missing keys.

## SmsMessage → `sms_messages`

**Structure:**
- There is no `updated_at`, because Mongo had `createdAt` only.
- The partial `patientId` index becomes `WHERE patient_id IS NOT NULL`.
- `patient_id` has a `// FK→patients` marker. **Watch:** patient erasure deletes these rows (`NON_CLINICAL` in `lib/patient-erasure.ts`), so a no-action FK is fine once erasure has run them first.
- TTL is 60 days on `created_at` (see the table above).

**Data copy:**
- `segments` and `status` are **NOT NULL candidates**.

## SmsUsage → `sms_usage`

**Structure:**
- There are no timestamps, matching Mongo.
- `(tenant_id, month)` is unique. `reserveSmsQuota` relies on that, and should be ported as `INSERT … ON CONFLICT (tenant_id, month) DO UPDATE SET segments = sms_usage.segments + $n WHERE sms_usage.segments + $n <= quota`.

**Data copy:**
- `segments` is a **NOT NULL candidate**.

## SmsPreference → `sms_preferences`

**Structure:**
- There is no `created_at`, because Mongo had `updatedAt` only.
- `tenant_id = null` means the preference applies to every clinic. The unique `(phone_e164, tenant_id)` uses NULLS NOT DISTINCT, so there is only one global row per number, as in Mongo.

**Data copy:**
- `optedOut` and `promoOptIn` are **NOT NULL candidates**.
- An opt-out must survive record erasure, and this table has no patient link, so nothing changes there.

## PushSubscription → `push_subscriptions`

**Structure:**
- `keys {p256dh, auth}` is jsonb NOT NULL, because it is read whole when sending.
- `endpoint` is unique. Port `findOneAndUpdate(upsert)` as `ON CONFLICT (endpoint) DO UPDATE`.

**Data copy:**
- A push subscription for a deleted user would break the FK. The copy step should drop those orphans.

## Conversation → `conversations`, `conversation_members`

**Structure:**
- `members[]` becomes the child table `conversation_members`, keyed by the composite PK `(conversation_id, user_id)` with a `position` column. Code updates members by position (`members.$`, `$[self]`, `$[other]`), filters them (`$elemMatch`, `'members.user'`) and sums `members.unread`. `members[0]` is the staff side of a support thread (`lib/support-chat.ts`), so order matters. Members had `_id: false`, so the table has no surrogate id.
- `support.{unread,lastReadAt}` is flattened to `support_unread` and `support_last_read_at`. Code filters on `support.unread > 0` and uses `$inc` on it. Both are null on direct conversations, since Mongo's default was `undefined`.
- `lastMessage.{body,sender,createdAt}` is flattened to `last_message_*`. Code conditionally updates on `lastMessage.createdAt` and `lastMessage.sender` (`$exists: false`). `last_message_sender_id = null` means the support team sent it.
- `kind` is nullable, with null meaning `direct`, matching Mongo.
- Indexes:
  - The unique `(tenant_id, member_key)` is kept.
  - The partial `(last_message_at DESC) WHERE kind = 'support'` is kept.
  - The multikey `{tenantId, 'members.user', lastMessageAt}` becomes `conversation_members_user_idx (user_id, conversation_id)` plus `conversations (tenant_id, last_message_at DESC)`.

**Behavior to port:**
- `conversationMemberKey` and `supportMemberKey` are helpers exported from the model file. Move them to `lib/data/messaging.ts`.
- The `min: 0` checks on `unread` and `support.unread` become CHECK constraints. Ported `$inc: -1` code must clamp, because Mongo's update operators skipped validators and Postgres won't.
- `lib/support-chat.ts`:
  - `bulkWrite` upserts with `$setOnInsert` per memberKey. Port it as `INSERT INTO conversations … ON CONFLICT (tenant_id, member_key) DO NOTHING RETURNING id`, then insert the member rows for the new ids.
  - The create path relies on a unique-key race followed by a retry read. Keep that with `ON CONFLICT`.
- The aggregation `$sum: '$members.unread'` becomes `SELECT sum(unread) FROM conversation_members cm JOIN conversations c … WHERE c.tenant_id = $1 AND cm.user_id = $2`.

**Data copy:**
- Members are written with `position = array index`.
- A duplicate user inside one `members` array would break the PK. That shouldn't happen, but the copy step should report it.
- `support_unread` may be negative if a `$inc: -1` ever raced, which would break the check. Clamp it to 0 on copy and report it.

## Message → `messages`, `message_hidden_for`

**Structure:**
- `conversation` is renamed to `conversation_id` and `sender` to `sender_id`.
- `hiddenFor[]` becomes the join table `message_hidden_for`, because code uses `$addToSet` on it and filters with `hiddenFor: { $ne: me }`. The filter becomes `NOT EXISTS (…)`.
- The conditional `required` on `sender` (unless `fromSupport`) becomes `messages_sender_chk`.
- `from_support` is nullable, because Mongoose defaulted it to `undefined`.
- `broadcast_id` is an FK to `support_broadcasts`, in the same file. It gets an extra partial index, as an FK join column.

**Behavior to port:**
- `body` has `trim` and `maxlength` `MESSAGE_MAX_LENGTH`. Enforce both in the app.
- A deleted message (`deletedAt`) keeps its body but must never be served (`DELETED_MESSAGE_PREVIEW`).

**Data copy:**
- A legacy message with no sender and no `fromSupport` fails the check. Report these rows.
- `hiddenFor` entries pointing at deleted users fail the FK. Drop them.

## SupportRequest → `support_requests`, `support_request_replies`

**Structure:**
- `replies[]` becomes the child table `support_request_replies`, because code `$push`es to it, counts it (`replies.length`) and projects `replies._id`. Each reply keeps its Mongo `_id` as `id`.
- The conditional `required` on `email` (`source !== 'patient'`) is left app-side.
- `patient_id` has **no FK** on purpose: support requests are kept after a patient is erased (`PATIENT_REFS_KEPT`), and patients are hard-deleted in delete mode.
- `tenant_id` is nullable, because rep and patient requests have no clinic.
- Every index is carried over, including the partial `(patient_id, kind, created_at DESC) WHERE patient_id IS NOT NULL`.

**Behavior to port:**
- The `email` requirement.
- Reply `message` has `maxlength` 10000.
- `lib/support.ts` `$push` plus `$set {status, lastActivityAt, lastReplyBy}` becomes one transaction: insert the reply with `position = (select count(*) …)`, then update the parent.

**Data copy:**
- `category` and `status` are **NOT NULL candidates**.
- Could `email` get a check `email is not null or source = 'patient'`? Only once prod has been checked: older requests may predate `source`.

## SupportBroadcast → `support_broadcasts`, `support_broadcast_tenants`

**Structure:**
- `tenantIds[]` becomes the join table `support_broadcast_tenants`. No rows means every active clinic.
- There is no `updated_at`.

**Behavior to port:**
- `body` has `maxlength` `MESSAGE_MAX_LENGTH`.

**Data copy:**
- `clinics` and `recipients` are **NOT NULL candidates**.

## PlatformAnnouncement → `platform_announcements`, `platform_announcement_tenants`

**Structure:**
- Same shape as SupportBroadcast: `tenantIds[]` becomes a join table, and there is no `updated_at`.

**Behavior to port:**
- `maxlength`: `title` 200, `message` 2000, `actionUrl` 500.

**Data copy:**
- `priority`, `clinics` and `recipients` are **NOT NULL candidates**.
- A `tenantIds` entry for a deleted tenant fails the FK. Drop it on copy.

## Hard deletes of users vs FKs (open question)

Users are hard-deleted in `app/api/staff/[id]`, `app/api/doctors/[id]`, `lib/automations/medrep-signup-cleanup.ts` and tenant onboarding rollback. These tables reference `users` with no-action FKs, which will block those deletes, or fail the copy for orphans that already exist:
- `notifications.user_id`
- `notification_preferences.user_id`
- `push_subscriptions.user_id`
- `conversation_members.user_id`
- `messages.sender_id`
- `conversations.last_message_sender_id`
- `support_requests.user_id`

Decide per table whether to use `ON DELETE CASCADE` (notifications, preferences, push subscriptions) or `SET NULL` (messages, last message sender, support requests), or to clean up in the delete paths.
