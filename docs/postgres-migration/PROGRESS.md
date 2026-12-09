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

## Still on Mongo in these files
- `app/lib/dal.ts`: the patient and eMCR session functions (Patient, EmcrAccount, HealthSummaryShareLink). They move with the patients domain.
- `lib/audit-log.ts`, `lib/audit-log-query.ts`, `lib/audit-archive.ts`, and `lib/account.ts` `loadAccountActivity` (audit reads). They move with platform.

## Next
- **Doctors and admins:** profiles still save through Mongoose with the `staff-user-link` hook, which writes User to Mongo. Covers `app/api/doctors/*` and tenant onboarding. Port them with the doctors domain, reusing `ensureStaffAccount` in `lib/data/staff.ts`, which needs generalising beyond the four staff kinds.
- **Doctor signature:** `app/api/account/signature` stays on Mongo until the doctors domain, because document printing reads it.
- Tenant onboarding (`app/api/tenants/onboard`) still creates roles through the Role model.
- 92 files still import `models/User`.
