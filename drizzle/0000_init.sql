CREATE TABLE "counters" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"key" text NOT NULL,
	"seq" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "counters_tenant_key_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","key")
);
--> statement-breakpoint
CREATE TABLE "accountants" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text,
	"employee_id" text,
	"department" text,
	"hire_date" timestamp with time zone,
	"address" text,
	"certification" text,
	"license_number" text,
	"schedule" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"availability_overrides" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"emergency_contact" jsonb,
	"internal_notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"performance_metrics" jsonb,
	"title" text,
	"bio" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accountants_tenant_email_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","email"),
	CONSTRAINT "accountants_status_chk" CHECK ("accountants"."status" in ('active', 'inactive', 'on-leave'))
);
--> statement-breakpoint
CREATE TABLE "admins" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text,
	"title" text,
	"department" text,
	"access_level" text DEFAULT 'full',
	"internal_notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"bio" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admins_tenant_email_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","email"),
	CONSTRAINT "admins_status_chk" CHECK ("admins"."status" in ('active', 'inactive', 'suspended')),
	CONSTRAINT "admins_access_level_chk" CHECK ("admins"."access_level" in ('full', 'limited'))
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"name" text NOT NULL,
	"key_id" text NOT NULL,
	"secret_hash" text NOT NULL,
	"preview" text NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by_id" char(24),
	"created_by_email" text,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_scopes_chk" CHECK ("api_keys"."scopes" <@ array['patients:read', 'patients:write', 'appointments:read', 'appointments:write', 'doctors:read', 'invoices:read']::text[])
);
--> statement-breakpoint
CREATE TABLE "doctor_internal_notes" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"doctor_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"note" text NOT NULL,
	"created_by_id" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"is_important" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "doctors" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text,
	"specialization_id" char(24),
	"license_number" text,
	"ptr" text DEFAULT '',
	"ptr_number" text,
	"philhealth_pan" text,
	"s2_number" text,
	"signature_image" text,
	"signature_updated_at" timestamp with time zone,
	"schedule" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"availability_overrides" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"performance_metrics" jsonb,
	"title" text,
	"qualifications" text[] DEFAULT '{}'::text[] NOT NULL,
	"bio" text,
	"department" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doctors_tenant_email_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","email"),
	CONSTRAINT "doctors_status_chk" CHECK ("doctors"."status" in ('active', 'inactive', 'on-leave'))
);
--> statement-breakpoint
CREATE TABLE "medical_technologists" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text,
	"employee_id" text,
	"department" text,
	"hire_date" timestamp with time zone,
	"address" text,
	"title" text,
	"specialization" text,
	"license_number" text,
	"emergency_contact" jsonb,
	"internal_notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"bio" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "medical_technologists_tenant_email_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","email"),
	CONSTRAINT "medical_technologists_status_chk" CHECK ("medical_technologists"."status" in ('active', 'inactive', 'on-leave'))
);
--> statement-breakpoint
CREATE TABLE "membership_referrals" (
	"membership_id" char(24) NOT NULL,
	"patient_id" char(24) NOT NULL,
	CONSTRAINT "membership_referrals_membership_id_patient_id_pk" PRIMARY KEY("membership_id","patient_id")
);
--> statement-breakpoint
CREATE TABLE "membership_transactions" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"membership_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"points" integer NOT NULL,
	"description" text NOT NULL,
	"related_entity_type" text,
	"related_entity_id" char(24),
	"performed_by_id" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_transactions_type_chk" CHECK ("membership_transactions"."type" in ('earn', 'redeem', 'expire', 'adjustment')),
	CONSTRAINT "membership_transactions_related_entity_type_chk" CHECK ("membership_transactions"."related_entity_type" in ('visit', 'appointment', 'invoice'))
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"patient_id" char(24) NOT NULL,
	"membership_number" text,
	"tier" text DEFAULT 'bronze' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"points" integer DEFAULT 0 NOT NULL,
	"total_points_earned" integer DEFAULT 0 NOT NULL,
	"total_points_redeemed" integer DEFAULT 0 NOT NULL,
	"join_date" timestamp with time zone DEFAULT now() NOT NULL,
	"expiry_date" timestamp with time zone,
	"renewal_date" timestamp with time zone,
	"expiry_reminders_sent" integer[],
	"expiry_reminders_for" timestamp with time zone,
	"discount_percentage" numeric(5, 2) DEFAULT 0 NOT NULL,
	"benefits" text[] DEFAULT '{}'::text[] NOT NULL,
	"referred_by_id" char(24),
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_tenant_patient_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","patient_id"),
	CONSTRAINT "memberships_tier_chk" CHECK ("memberships"."tier" in ('bronze', 'silver', 'gold', 'platinum')),
	CONSTRAINT "memberships_status_chk" CHECK ("memberships"."status" in ('active', 'inactive', 'expired', 'suspended'))
);
--> statement-breakpoint
CREATE TABLE "nurses" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text,
	"employee_id" text,
	"license_number" text,
	"department" text,
	"specialization" text,
	"hire_date" timestamp with time zone,
	"address" text,
	"schedule" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"availability_overrides" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"emergency_contact" jsonb,
	"internal_notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"performance_metrics" jsonb,
	"title" text,
	"qualifications" text[] DEFAULT '{}'::text[] NOT NULL,
	"bio" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nurses_tenant_email_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","email"),
	CONSTRAINT "nurses_status_chk" CHECK ("nurses"."status" in ('active', 'inactive', 'on-leave'))
);
--> statement-breakpoint
CREATE TABLE "permissions" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"user_id" char(24),
	"role_id" char(24),
	"resource" text NOT NULL,
	"actions" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "permissions_user_xor_role_chk" CHECK (num_nonnulls("permissions"."user_id", "permissions"."role_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "receptionists" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text,
	"employee_id" text,
	"department" text,
	"hire_date" timestamp with time zone,
	"address" text,
	"schedule" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"availability_overrides" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"emergency_contact" jsonb,
	"internal_notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"performance_metrics" jsonb,
	"title" text,
	"bio" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receptionists_tenant_email_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","email"),
	CONSTRAINT "receptionists_status_chk" CHECK ("receptionists"."status" in ('active', 'inactive', 'on-leave'))
);
--> statement-breakpoint
CREATE TABLE "role_permissions" (
	"role_id" char(24) NOT NULL,
	"permission_id" char(24) NOT NULL,
	CONSTRAINT "role_permissions_role_id_permission_id_pk" PRIMARY KEY("role_id","permission_id")
);
--> statement-breakpoint
CREATE TABLE "roles" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"name" text NOT NULL,
	"display_name" text NOT NULL,
	"description" text,
	"level" integer,
	"is_active" boolean DEFAULT true NOT NULL,
	"default_permissions" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roles_tenant_name_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","name"),
	CONSTRAINT "roles_name_chk" CHECK ("roles"."name" in ('admin', 'doctor', 'nurse', 'receptionist', 'accountant', 'medical-representative', 'medical-technologist'))
);
--> statement-breakpoint
CREATE TABLE "rooms" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"name" text NOT NULL,
	"room_number" text,
	"floor" integer,
	"building" text,
	"room_type" text DEFAULT 'consultation' NOT NULL,
	"capacity" integer,
	"equipment" text[] DEFAULT '{}'::text[] NOT NULL,
	"amenities" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text DEFAULT 'available' NOT NULL,
	"notes" text,
	"schedule" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"availability_overrides" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rooms_tenant_name_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","name"),
	CONSTRAINT "rooms_room_type_chk" CHECK ("rooms"."room_type" in ('consultation', 'examination', 'procedure', 'surgery', 'other')),
	CONSTRAINT "rooms_status_chk" CHECK ("rooms"."status" in ('available', 'occupied', 'maintenance', 'unavailable'))
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"clinic_name" text DEFAULT 'MyClinicSoft' NOT NULL,
	"clinic_address" text DEFAULT '',
	"clinic_phone" text DEFAULT '',
	"clinic_email" text DEFAULT '',
	"clinic_website" text DEFAULT '',
	"tax_id" text DEFAULT '',
	"license_number" text DEFAULT '',
	"ptr" text DEFAULT '',
	"business_hours" jsonb DEFAULT '[{"day":"monday","open":"09:00","close":"17:00","closed":false},{"day":"tuesday","open":"09:00","close":"17:00","closed":false},{"day":"wednesday","open":"09:00","close":"17:00","closed":false},{"day":"thursday","open":"09:00","close":"17:00","closed":false},{"day":"friday","open":"09:00","close":"17:00","closed":false},{"day":"saturday","open":"09:00","close":"13:00","closed":false},{"day":"sunday","open":"09:00","close":"13:00","closed":true}]'::jsonb,
	"appointment_settings" jsonb DEFAULT '{"defaultDuration":30,"reminderHoursBefore":[24,2],"allowOnlineBooking":true,"teleconsultBooking":false,"requireConfirmation":false,"maxAdvanceBookingDays":90,"minAdvanceBookingHours":2}'::jsonb,
	"communication_settings" jsonb DEFAULT '{"smsEnabled":true,"emailEnabled":false,"appointmentReminders":true,"labResultNotifications":true,"invoiceReminders":true}'::jsonb,
	"billing_settings" jsonb DEFAULT '{"currency":"PHP","taxRate":0,"paymentTerms":30,"lateFeePercentage":0,"invoicePrefix":"INV","allowPartialPayments":true}'::jsonb,
	"queue_settings" jsonb DEFAULT '{"enableQueue":true,"autoAssignRooms":false,"estimatedWaitTimeMinutes":15,"displayQueuePublicly":false,"patientSelfCheckIn":false,"displayVideos":[],"displayAds":[],"displayNames":"first-initial","displayByDoctor":false,"displayTicker":""}'::jsonb,
	"general_settings" jsonb DEFAULT '{"timezone":"Asia/Manila","dateFormat":"MM/DD/YYYY","timeFormat":"12h","itemsPerPage":20,"enableAuditLog":true,"sessionTimeoutMinutes":480}'::jsonb,
	"integration_settings" jsonb DEFAULT '{"twilioEnabled":false,"smtpEnabled":false}'::jsonb,
	"automation_settings" jsonb DEFAULT '{"autoInvoiceGeneration":true,"autoPaymentReminders":true,"autoLowStockAlerts":true,"autoLabNotifications":true,"autoExpiryMonitoring":true,"autoAppointmentConfirmation":true,"autoPrescriptionRefills":true,"autoFollowupScheduling":true,"autoDailyReports":true,"autoWelcomeMessages":true,"autoVisitSummaries":true,"autoNoShowHandling":true,"autoWaitlistManagement":true,"autoBirthdayGreetings":true,"autoHealthReminders":true,"autoFeedbackCollection":true,"autoRecurringAppointments":true,"autoMedicationAdherence":true,"autoBroadcastMessaging":true,"autoPeriodicReports":true,"autoStaffPerformanceReports":true,"autoInsuranceVerification":true,"autoQueueOptimization":false,"autoCallNextPatient":false,"autoDataRetention":true,"autoSmartAssignment":true,"autoInventoryReordering":true,"autoPrescriptionExpiryWarnings":true,"autoDocumentExpiryTracking":true,"autoCancellationPolicies":true,"autoFrontDeskCatchUp":true}'::jsonb,
	"display_settings" jsonb DEFAULT '{"theme":"light","sidebarCollapsed":false,"showNotifications":true}'::jsonb,
	"prescription_digital_signature_enabled" boolean DEFAULT true,
	"prescription_paper_size" text DEFAULT 'A4',
	"philhealth_settings" jsonb DEFAULT '{"enabled":false,"hciAccreditationNo":"","filingDays":60}'::jsonb,
	"bir_settings" jsonb DEFAULT '{"enabled":false,"regime":"non_vat","vatRate":12,"pricesIncludeVat":true,"professionalFeeVatClass":"vatable","registeredName":"","branchCode":"00000","permitNumber":"","permitIssuedOn":"","serialPrefix":"","serialStart":1,"serialEnd":0}'::jsonb,
	"rep_visit_enabled" boolean DEFAULT false NOT NULL,
	"rep_visit_open_to_all_reps" boolean DEFAULT false NOT NULL,
	"rep_visit_settings" jsonb DEFAULT '{"slotMinutes":15,"maxAdvanceDays":30,"windows":[],"instructions":""}'::jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settings_tenant_uq" UNIQUE NULLS NOT DISTINCT("tenant_id"),
	CONSTRAINT "settings_prescription_paper_size_chk" CHECK ("settings"."prescription_paper_size" in ('A5', 'A4'))
);
--> statement-breakpoint
CREATE TABLE "settings_display_ad_files" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"settings_id" char(24) NOT NULL,
	"url" text NOT NULL,
	"bytes" integer DEFAULT 0 NOT NULL,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "specializations" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"category" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "staff" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text,
	"staff_type" text,
	"employee_id" text,
	"department" text,
	"position" text,
	"hire_date" timestamp with time zone,
	"address" text,
	"emergency_contact" jsonb,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_tenant_email_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","email"),
	CONSTRAINT "staff_status_chk" CHECK ("staff"."status" in ('active', 'inactive', 'on-leave')),
	CONSTRAINT "staff_staff_type_chk" CHECK ("staff"."staff_type" in ('nurse', 'receptionist', 'accountant', 'employee', 'staff'))
);
--> statement-breakpoint
CREATE TABLE "tenant_payments" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"transaction_id" text NOT NULL,
	"order_id" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"currency" text DEFAULT 'PHP' NOT NULL,
	"payer_email" text,
	"plan" text NOT NULL,
	"billing_cycle" text DEFAULT 'monthly' NOT NULL,
	"months" integer,
	"sponsorship_id" char(24),
	"status" text DEFAULT 'completed' NOT NULL,
	"paid_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_payments_status_chk" CHECK ("tenant_payments"."status" in ('completed', 'refunded', 'failed')),
	CONSTRAINT "tenant_payments_billing_cycle_chk" CHECK ("tenant_payments"."billing_cycle" in ('monthly', 'yearly'))
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"subdomain" text NOT NULL,
	"display_name" text,
	"location_code" text,
	"email" text,
	"phone" text,
	"address" jsonb,
	"settings" jsonb,
	"billing_profile" jsonb,
	"status" text DEFAULT 'active' NOT NULL,
	"referral_code_id" char(24),
	"referral_code" text,
	"referral_rep_id" char(24),
	"referral_at" timestamp with time zone,
	"subscription_plan" text,
	"subscription_status" text DEFAULT 'active',
	"subscription_billing_cycle" text DEFAULT 'monthly',
	"subscription_expires_at" timestamp with time zone,
	"subscription_renewal_at" timestamp with time zone,
	"subscription_last_order_id" text,
	"subscription_paypal_order_id" text,
	"subscription_trial_warnings_sent" integer[],
	"subscription_usage_alert_levels" jsonb,
	"sponsor_sponsorship_id" char(24),
	"sponsor_rep_id" char(24),
	"sponsor_rep_name" text,
	"sponsor_company" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenants_status_chk" CHECK ("tenants"."status" in ('active', 'inactive', 'suspended')),
	CONSTRAINT "tenants_subscription_status_chk" CHECK ("tenants"."subscription_status" in ('active', 'cancelled', 'expired')),
	CONSTRAINT "tenants_subscription_billing_cycle_chk" CHECK ("tenants"."subscription_billing_cycle" in ('monthly', 'yearly')),
	CONSTRAINT "tenants_subdomain_format_chk" CHECK ("tenants"."subdomain" ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'),
	CONSTRAINT "tenants_location_code_format_chk" CHECK ("tenants"."location_code" ~ '^[a-z0-9]{2,6}$')
);
--> statement-breakpoint
CREATE TABLE "user_permissions" (
	"user_id" char(24) NOT NULL,
	"permission_id" char(24) NOT NULL,
	CONSTRAINT "user_permissions_user_id_permission_id_pk" PRIMARY KEY("user_id","permission_id")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"password" text NOT NULL,
	"tenant_id" char(24),
	"role_id" char(24) NOT NULL,
	"staff_info_id" char(24),
	"admin_profile_id" char(24),
	"doctor_profile_id" char(24),
	"nurse_profile_id" char(24),
	"receptionist_profile_id" char(24),
	"accountant_profile_id" char(24),
	"medical_representative_profile_id" char(24),
	"medical_technologist_profile_id" char(24),
	"status" text DEFAULT 'active' NOT NULL,
	"last_login" timestamp with time zone,
	"totp_secret" text,
	"totp_enabled" boolean DEFAULT false NOT NULL,
	"totp_pending_secret" text,
	"totp_last_used_step" integer,
	"session_version" integer DEFAULT 0 NOT NULL,
	"revoked_sessions" jsonb,
	"must_set_password" boolean DEFAULT false NOT NULL,
	"invite_token_hash" text,
	"invite_expires_at" timestamp with time zone,
	"temp_password" text,
	"temp_password_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_tenant_email_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","email"),
	CONSTRAINT "users_status_chk" CHECK ("users"."status" in ('active', 'inactive', 'suspended')),
	CONSTRAINT "users_single_profile_chk" CHECK (num_nonnulls("users"."staff_info_id", "users"."admin_profile_id", "users"."doctor_profile_id", "users"."nurse_profile_id", "users"."receptionist_profile_id", "users"."accountant_profile_id", "users"."medical_representative_profile_id", "users"."medical_technologist_profile_id") <= 1)
);
--> statement-breakpoint
CREATE TABLE "activation_codes" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"code_encrypted" text NOT NULL,
	"last4" text NOT NULL,
	"batch_id" char(24) NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"status" text DEFAULT 'unsold' NOT NULL,
	"redeemed_by_id" char(24),
	"redeemed_at" timestamp with time zone,
	"voided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "activation_codes_status_chk" CHECK ("activation_codes"."status" in ('unsold', 'redeemed', 'void'))
);
--> statement-breakpoint
CREATE TABLE "emcr_access_requests" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"patient_id" char(24),
	"account_id" char(24),
	"relationship" text,
	"first_name" text NOT NULL,
	"last_name" text,
	"date_of_birth" timestamp with time zone,
	"contact_phone" text,
	"contact_email" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by_id" char(24),
	"decided_at" timestamp with time zone,
	"note" text,
	"terms_accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emcr_access_requests_kind_chk" CHECK ("emcr_access_requests"."kind" in ('access', 'adult_profile')),
	CONSTRAINT "emcr_access_requests_status_chk" CHECK ("emcr_access_requests"."status" in ('pending', 'approved', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "emcr_account_dependents" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"account_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"patient_id" char(24) NOT NULL,
	"relationship" text,
	"source" text NOT NULL,
	"tenant_id" char(24),
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emcr_account_dependents_source_chk" CHECK ("emcr_account_dependents"."source" in ('phone_dob', 'clinic'))
);
--> statement-breakpoint
CREATE TABLE "emcr_accounts" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"phone" text,
	"self_patient_id" char(24),
	"otp" text,
	"otp_expiry" timestamp with time zone,
	"otp_attempts" integer DEFAULT 0 NOT NULL,
	"password" text,
	"password_set_at" timestamp with time zone,
	"password_set_by" text,
	"must_change_password" boolean,
	"password_tenant_id" char(24),
	"login_id" text,
	"terms_accepted_at" timestamp with time zone,
	"activation_plan" text,
	"activation_activated_at" timestamp with time zone,
	"activation_expires_at" timestamp with time zone,
	"activation_reminders_sent" text[],
	"activation_history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"disabled" boolean,
	"session_version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emcr_accounts_password_set_by_chk" CHECK ("emcr_accounts"."password_set_by" in ('user', 'staff')),
	CONSTRAINT "emcr_accounts_activation_plan_chk" CHECK ("emcr_accounts"."activation_plan" in ('basic', 'plus'))
);
--> statement-breakpoint
CREATE TABLE "emcr_invite_dependents" (
	"invite_id" char(24) NOT NULL,
	"patient_id" char(24) NOT NULL,
	CONSTRAINT "emcr_invite_dependents_invite_id_patient_id_pk" PRIMARY KEY("invite_id","patient_id")
);
--> statement-breakpoint
CREATE TABLE "emcr_invites" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"mode" text NOT NULL,
	"patient_id" char(24) NOT NULL,
	"relationship" text,
	"phone" text NOT NULL,
	"channel" text NOT NULL,
	"issued_by_id" char(24),
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"used_by_account_id" char(24),
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emcr_invites_mode_chk" CHECK ("emcr_invites"."mode" in ('self', 'guardian')),
	CONSTRAINT "emcr_invites_channel_chk" CHECK ("emcr_invites"."channel" in ('print', 'sms', 'both'))
);
--> statement-breakpoint
CREATE TABLE "health_summary_share_links" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"patient_id" char(24) NOT NULL,
	"tenant_id" char(24),
	"shared_by_id" char(24),
	"account_id" char(24),
	"label" text,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"access_count" integer DEFAULT 0 NOT NULL,
	"last_accessed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mobile_devices" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"patient_id" char(24),
	"user_id" char(24),
	"tenant_id" char(24),
	"device_id" text NOT NULL,
	"push_token" text,
	"platform" text NOT NULL,
	"app_version" text,
	"push_prefs" jsonb,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mobile_devices_patient_device_uq" UNIQUE NULLS NOT DISTINCT("patient_id","device_id"),
	CONSTRAINT "mobile_devices_platform_chk" CHECK ("mobile_devices"."platform" in ('ios', 'android')),
	CONSTRAINT "mobile_devices_single_owner_chk" CHECK (num_nonnulls("mobile_devices"."patient_id", "mobile_devices"."user_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "patient_attachments" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"patient_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"filename" text NOT NULL,
	"content_type" text,
	"size" integer,
	"url" text,
	"grid_fs_id" char(24),
	"uploaded_by_id" char(24),
	"tenant_id" char(24),
	"upload_date" timestamp with time zone DEFAULT now() NOT NULL,
	"notes" text
);
--> statement-breakpoint
CREATE TABLE "patient_guardians" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"patient_id" char(24) NOT NULL,
	"guardian_patient_id" char(24) NOT NULL,
	"relationship" text,
	"source" text NOT NULL,
	"tenant_id" char(24),
	"added_by_id" char(24),
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patient_guardians_source_chk" CHECK ("patient_guardians"."source" in ('phone', 'clinic'))
);
--> statement-breakpoint
CREATE TABLE "patient_messages" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"patient_id" char(24) NOT NULL,
	"kind" text DEFAULT 'message' NOT NULL,
	"title" text NOT NULL,
	"message" text NOT NULL,
	"sender" jsonb NOT NULL,
	"batch_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patient_messages_kind_chk" CHECK ("patient_messages"."kind" in ('message', 'announcement'))
);
--> statement-breakpoint
CREATE TABLE "patient_notes" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"patient_id" char(24) NOT NULL,
	"author_user_id" char(24) NOT NULL,
	"author_name" text NOT NULL,
	"author_role" text NOT NULL,
	"content" text NOT NULL,
	"visibility" text DEFAULT 'internal' NOT NULL,
	"priority" text DEFAULT 'normal',
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"attachments" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patient_notes_visibility_chk" CHECK ("patient_notes"."visibility" in ('private', 'internal', 'shared')),
	CONSTRAINT "patient_notes_priority_chk" CHECK ("patient_notes"."priority" in ('low', 'normal', 'high'))
);
--> statement-breakpoint
CREATE TABLE "patient_pre_existing_conditions" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"patient_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"condition" text NOT NULL,
	"diagnosis_date" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"notes" text,
	CONSTRAINT "patient_pre_existing_conditions_status_chk" CHECK ("patient_pre_existing_conditions"."status" in ('active', 'resolved', 'chronic'))
);
--> statement-breakpoint
CREATE TABLE "patient_tenants" (
	"patient_id" char(24) NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "patient_tenants_patient_id_tenant_id_pk" PRIMARY KEY("patient_id","tenant_id")
);
--> statement-breakpoint
CREATE TABLE "patients" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"patient_code" text,
	"first_name" text NOT NULL,
	"middle_name" text,
	"last_name" text NOT NULL,
	"suffix" text,
	"date_of_birth" timestamp with time zone NOT NULL,
	"sex" text NOT NULL,
	"civil_status" text,
	"nationality" text,
	"occupation" text,
	"email" text,
	"phone" text NOT NULL,
	"contacts_phone" text,
	"contacts_email" text,
	"contacts_address" text,
	"address_street" text,
	"address_city" text,
	"address_state" text,
	"address_zip_code" text,
	"emergency_contact" jsonb,
	"identifiers_phil_health" text,
	"identifiers_gov_id" text,
	"identifiers_other" jsonb,
	"medical_history" text DEFAULT '',
	"allergies" jsonb,
	"immunizations" jsonb,
	"social_history" jsonb,
	"family_history" jsonb,
	"discount_eligibility" jsonb,
	"profile_image" text,
	"password" text,
	"otp" text,
	"otp_expiry" timestamp with time zone,
	"otp_attempts" integer DEFAULT 0 NOT NULL,
	"session_version" integer DEFAULT 0 NOT NULL,
	"revoked_sessions" jsonb,
	"login_qr_token_hash" text,
	"login_qr_token_expiry" timestamp with time zone,
	"login_qr_tenant_id" char(24),
	"password_tenant_id" char(24),
	"account_id" char(24),
	"self_registered" boolean,
	"read_notification_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"segment_is_vip" boolean DEFAULT false NOT NULL,
	"segment_is_high_risk" boolean DEFAULT false NOT NULL,
	"segment_is_high_utilizer" boolean DEFAULT false NOT NULL,
	"segment_has_recurring_no_show" boolean DEFAULT false NOT NULL,
	"segment_is_pending_verification" boolean DEFAULT false NOT NULL,
	"segment_has_outstanding_balance" boolean DEFAULT false NOT NULL,
	"last_birthday_greeting_at" timestamp with time zone,
	"emcr_instructions_sent_at" timestamp with time zone,
	"last_health_reminder_at" timestamp with time zone,
	"reengagement_sent_at" timestamp with time zone,
	"appointment_restriction" text,
	"restriction_applied_at" timestamp with time zone,
	"no_show_notified_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patients_sex_chk" CHECK ("patients"."sex" in ('male', 'female', 'other')),
	CONSTRAINT "patients_appointment_restriction_chk" CHECK ("patients"."appointment_restriction" in ('none', 'deposit_required', 'walk_in_only', 'banned'))
);
--> statement-breakpoint
CREATE TABLE "surveys" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"visit_id" char(24) NOT NULL,
	"patient_id" char(24),
	"overall_rating" integer NOT NULL,
	"doctor_rating" integer,
	"staff_rating" integer,
	"facility_rating" integer,
	"wait_time_rating" integer,
	"comments" text,
	"would_recommend" boolean,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "voucher_batches" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"batch_number" text NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"clinic_name" text NOT NULL,
	"plan" text DEFAULT 'basic' NOT NULL,
	"quantity" integer NOT NULL,
	"days" integer NOT NULL,
	"face_value" numeric(12, 2) NOT NULL,
	"wholesale_price" numeric(12, 2) NOT NULL,
	"status" text DEFAULT 'unpaid' NOT NULL,
	"paid_at" timestamp with time zone,
	"received_by" text,
	"payment_ref" text,
	"amount_received" numeric(12, 2),
	"voided_at" timestamp with time zone,
	"void_reason" text,
	"notes" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voucher_batches_plan_chk" CHECK ("voucher_batches"."plan" in ('basic', 'plus')),
	CONSTRAINT "voucher_batches_status_chk" CHECK ("voucher_batches"."status" in ('unpaid', 'paid', 'void'))
);
--> statement-breakpoint
CREATE TABLE "waitlist_entries" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"patient_id" char(24) NOT NULL,
	"doctor_id" char(24),
	"preferred_date" timestamp with time zone,
	"preferred_time" text,
	"priority" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"filled_appointment_id" char(24),
	"filled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "waitlist_entries_status_chk" CHECK ("waitlist_entries"."status" in ('waiting', 'filled', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "appointments" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"patient_id" char(24) NOT NULL,
	"doctor_id" char(24),
	"provider_id" char(24),
	"appointment_code" text,
	"appointment_date" timestamp with time zone,
	"appointment_time" text,
	"scheduled_at" timestamp with time zone,
	"duration" integer DEFAULT 30,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"is_walk_in" boolean DEFAULT false NOT NULL,
	"queue_number" integer,
	"estimated_wait_time" integer,
	"queue_id" char(24),
	"room" text,
	"modality" text DEFAULT 'in-person' NOT NULL,
	"teleconsult_room_name" text,
	"reason" text,
	"notes" text DEFAULT '',
	"created_by_id" char(24),
	"archived" boolean,
	"archived_at" timestamp with time zone,
	"reminder_sent_at" timestamp with time zone,
	"reminder_claimed_at" timestamp with time zone,
	"insurance_checked_at" timestamp with time zone,
	"recurring_parent_id" char(24),
	"recurring_occurrence_date" date,
	"waitlist_processed_at" timestamp with time zone,
	"waitlist_filled_by_id" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appointments_status_chk" CHECK ("appointments"."status" in ('pending', 'scheduled', 'confirmed', 'rescheduled', 'no-show', 'completed', 'cancelled')),
	CONSTRAINT "appointments_modality_chk" CHECK ("appointments"."modality" in ('in-person', 'teleconsult'))
);
--> statement-breakpoint
CREATE TABLE "clinical_templates" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"owner_id" char(24) NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"specialty" text,
	"shared" boolean DEFAULT false NOT NULL,
	"shortcut" text,
	"text" text,
	"visit" jsonb,
	"medications" jsonb,
	"usage_count" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clinical_templates_kind_chk" CHECK ("clinical_templates"."kind" in ('visit', 'prescription', 'phrase'))
);
--> statement-breakpoint
CREATE TABLE "document_requests" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"patient_id" char(24) NOT NULL,
	"kind" text NOT NULL,
	"request_code" text NOT NULL,
	"purpose" text NOT NULL,
	"purpose_note" text,
	"visit_id" char(24),
	"period_from" date,
	"period_to" date,
	"abstract" jsonb,
	"abstract_author_id" char(24),
	"abstract_saved_at" timestamp with time zone,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by_id" char(24),
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"cutoff" timestamp with time zone,
	"available_until" timestamp with time zone,
	"download_count" integer DEFAULT 0 NOT NULL,
	"last_downloaded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_requests_kind_chk" CHECK ("document_requests"."kind" in ('medical_records', 'medical_certificate', 'clinical_abstract')),
	CONSTRAINT "document_requests_purpose_chk" CHECK ("document_requests"."purpose" in ('personal', 'second_opinion', 'sick_leave', 'school', 'fit_to_work', 'insurance', 'employment', 'travel', 'legal', 'other')),
	CONSTRAINT "document_requests_status_chk" CHECK ("document_requests"."status" in ('pending', 'released', 'declined', 'cancelled', 'revoked'))
);
--> statement-breakpoint
CREATE TABLE "document_seals" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"serial" text NOT NULL,
	"document_type" text NOT NULL,
	"document_id" char(24) NOT NULL,
	"document_code" text,
	"copy_type" text DEFAULT 'original' NOT NULL,
	"print_number" integer DEFAULT 1 NOT NULL,
	"content_hash" text NOT NULL,
	"signature" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"issued_by_id" char(24),
	"issued_by_name" text,
	"ip_address" text,
	"user_agent" text,
	"verification_count" integer DEFAULT 0 NOT NULL,
	"last_verified_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by_id" char(24),
	"revoked_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_seals_document_type_chk" CHECK ("document_seals"."document_type" in ('prescription', 'medical_certificate', 'lab_request', 'lab_request_form', 'referral_letter', 'medical_records', 'clinical_abstract', 'receipt')),
	CONSTRAINT "document_seals_copy_type_chk" CHECK ("document_seals"."copy_type" in ('original', 'patient', 'clinic'))
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"document_code" text,
	"title" text NOT NULL,
	"description" text,
	"category" text NOT NULL,
	"document_type" text NOT NULL,
	"filename" text NOT NULL,
	"original_filename" text NOT NULL,
	"content_type" text NOT NULL,
	"size" integer NOT NULL,
	"url" text NOT NULL,
	"thumbnail_url" text,
	"patient_id" char(24),
	"visit_id" char(24),
	"appointment_id" char(24),
	"lab_result_id" char(24),
	"invoice_id" char(24),
	"tags" text[],
	"scanned" boolean DEFAULT false NOT NULL,
	"ocr_text" text,
	"expiry_date" timestamp with time zone,
	"expiry_alerts_sent" integer[],
	"metadata" jsonb,
	"referral" jsonb,
	"imaging" jsonb,
	"medical_certificate_issue_date" timestamp with time zone,
	"medical_certificate_valid_until" timestamp with time zone,
	"medical_certificate_purpose" text,
	"medical_certificate_restrictions" text,
	"lab_result_metadata" jsonb,
	"uploaded_by_id" char(24),
	"upload_date" timestamp with time zone DEFAULT now() NOT NULL,
	"last_modified_by_id" char(24),
	"last_modified_date" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"is_confidential" boolean DEFAULT false NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_category_chk" CHECK ("documents"."category" in ('referral', 'laboratory_result', 'imaging', 'medical_certificate', 'prescription', 'invoice', 'id', 'insurance', 'other')),
	CONSTRAINT "documents_document_type_chk" CHECK ("documents"."document_type" in ('pdf', 'image', 'word', 'excel', 'other')),
	CONSTRAINT "documents_status_chk" CHECK ("documents"."status" in ('active', 'archived', 'deleted'))
);
--> statement-breakpoint
CREATE TABLE "imaging" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"visit_id" char(24),
	"patient_id" char(24) NOT NULL,
	"ordered_by_id" char(24),
	"modality" text,
	"body_part" text,
	"order_date" timestamp with time zone DEFAULT now() NOT NULL,
	"findings" text,
	"impression" text,
	"images" jsonb,
	"status" text DEFAULT 'ordered' NOT NULL,
	"reported_by_id" char(24),
	"reported_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "imaging_status_chk" CHECK ("imaging"."status" in ('ordered', 'completed', 'reported', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "lab_result_attachments" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"position" integer NOT NULL,
	"filename" text NOT NULL,
	"content_type" text,
	"size" integer,
	"url" text,
	"grid_fs_id" char(24),
	"uploaded_by_id" char(24),
	"tenant_id" char(24),
	"upload_date" timestamp with time zone DEFAULT now() NOT NULL,
	"notes" text,
	"lab_result_id" char(24) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lab_results" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"visit_id" char(24),
	"patient_id" char(24) NOT NULL,
	"ordered_by_id" char(24),
	"order_date" timestamp with time zone DEFAULT now() NOT NULL,
	"request_code" text,
	"order_code" text,
	"request_test_type" text,
	"request_test_code" text,
	"request_description" text,
	"request_urgency" text DEFAULT 'routine',
	"request_special_instructions" text,
	"request_fasting_required" boolean DEFAULT false,
	"request_preparation_notes" text,
	"third_party_lab_name" text,
	"third_party_lab_id" text,
	"third_party_lab_code" text,
	"third_party_integration_type" text,
	"third_party_api_endpoint" text,
	"third_party_api_key" text,
	"third_party_external_request_id" text,
	"third_party_external_result_id" text,
	"third_party_status" text,
	"third_party_sent_at" timestamp with time zone,
	"third_party_received_at" timestamp with time zone,
	"third_party_error_message" text,
	"results" jsonb,
	"result_date" timestamp with time zone,
	"interpretation" text,
	"reference_ranges" jsonb,
	"abnormal_flags" jsonb,
	"status" text DEFAULT 'ordered' NOT NULL,
	"received_by_id" char(24),
	"received_at" timestamp with time zone,
	"performed_by_id" char(24),
	"reviewed_by_id" char(24),
	"reviewed_at" timestamp with time zone,
	"awaiting_review" boolean,
	"results_in_notice_at" timestamp with time zone,
	"notification_sent" boolean DEFAULT false NOT NULL,
	"notification_claimed_at" timestamp with time zone,
	"notification_sent_at" timestamp with time zone,
	"notification_method" text,
	"notification_attempts" integer,
	"notification_failed_at" timestamp with time zone,
	"archived" boolean,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lab_results_status_chk" CHECK ("lab_results"."status" in ('ordered', 'in-progress', 'completed', 'reviewed', 'cancelled')),
	CONSTRAINT "lab_results_request_urgency_chk" CHECK ("lab_results"."request_urgency" in ('routine', 'urgent', 'stat')),
	CONSTRAINT "lab_results_third_party_integration_type_chk" CHECK ("lab_results"."third_party_integration_type" in ('manual', 'api', 'hl7', 'other')),
	CONSTRAINT "lab_results_third_party_status_chk" CHECK ("lab_results"."third_party_status" in ('pending', 'sent', 'received', 'error')),
	CONSTRAINT "lab_results_notification_method_chk" CHECK ("lab_results"."notification_method" in ('email', 'sms', 'both'))
);
--> statement-breakpoint
CREATE TABLE "prescription_dispenses" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"prescription_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"pharmacy_id" text,
	"pharmacy_name" text,
	"dispensed_at" timestamp with time zone,
	"dispensed_by" text,
	"quantity_dispensed" double precision,
	"items" jsonb,
	"notes" text,
	"tracking_number" text
);
--> statement-breakpoint
CREATE TABLE "prescription_medications" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"prescription_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"medicine_id" char(24),
	"name" text NOT NULL,
	"generic_name" text,
	"form" text,
	"strength" text,
	"dose" text,
	"route" text,
	"frequency" text,
	"duration_days" integer,
	"quantity" double precision,
	"instructions" text,
	"calculated_dosage" jsonb
);
--> statement-breakpoint
CREATE TABLE "prescriptions" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"prescription_code" text,
	"visit_id" char(24),
	"patient_id" char(24) NOT NULL,
	"prescribed_by_id" char(24),
	"content_author_id" char(24),
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"notes" text,
	"status" text DEFAULT 'active' NOT NULL,
	"pharmacy_dispense_id" text,
	"digital_signature" jsonb,
	"printable" boolean DEFAULT true NOT NULL,
	"copies" jsonb,
	"drug_interactions" jsonb,
	"archived" boolean,
	"archived_at" timestamp with time zone,
	"expiry_warnings_sent" integer[],
	"refill_reminders_sent" integer[],
	"last_medication_reminder_slot" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prescriptions_status_chk" CHECK ("prescriptions"."status" in ('active', 'completed', 'cancelled', 'dispensed', 'partially-dispensed'))
);
--> statement-breakpoint
CREATE TABLE "procedures" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"visit_id" char(24),
	"patient_id" char(24) NOT NULL,
	"type" text,
	"performed_by_id" char(24),
	"date" timestamp with time zone DEFAULT now() NOT NULL,
	"details" text,
	"outcome" text,
	"attachments" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "queues" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"queue_number" text,
	"queue_type" text NOT NULL,
	"patient_id" char(24) NOT NULL,
	"patient_name" text,
	"appointment_id" char(24),
	"visit_id" char(24),
	"doctor_id" char(24),
	"room_id" char(24),
	"status" text DEFAULT 'waiting' NOT NULL,
	"away_reason" text,
	"priority" integer DEFAULT 0 NOT NULL,
	"estimated_wait_time" integer,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"called_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"checked_in" boolean DEFAULT false NOT NULL,
	"checked_in_at" timestamp with time zone,
	"check_in_method" text,
	"qr_code" text,
	"position_notified" integer,
	"consultation_duration" integer,
	"completion_notes" text,
	"next_action" text,
	"vitals" jsonb,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "queues_queue_type_chk" CHECK ("queues"."queue_type" in ('appointment', 'walk-in', 'follow-up')),
	CONSTRAINT "queues_status_chk" CHECK ("queues"."status" in ('waiting', 'in-progress', 'away', 'completed', 'cancelled', 'no-show')),
	CONSTRAINT "queues_away_reason_chk" CHECK ("queues"."away_reason" in ('lab', 'missed')),
	CONSTRAINT "queues_check_in_method_chk" CHECK ("queues"."check_in_method" in ('manual', 'qr_code', 'kiosk', 'app')),
	CONSTRAINT "queues_next_action_chk" CHECK ("queues"."next_action" in ('billing', 'pharmacy', 'lab', 'checkout'))
);
--> statement-breakpoint
CREATE TABLE "referrals" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"referral_code" text,
	"type" text NOT NULL,
	"referring_doctor_id" char(24),
	"referring_patient_id" char(24),
	"referring_clinic" text,
	"referring_contact_name" text,
	"referring_contact_phone" text,
	"referring_contact_email" text,
	"receiving_doctor_id" char(24),
	"receiving_clinic" text,
	"patient_id" char(24) NOT NULL,
	"reason" text NOT NULL,
	"urgency" text DEFAULT 'routine' NOT NULL,
	"specialty" text,
	"notes" text,
	"chief_complaint" text,
	"diagnosis" text,
	"relevant_history" text,
	"medications" text[],
	"attachments" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"referred_date" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_date" timestamp with time zone,
	"completed_date" timestamp with time zone,
	"declined_date" timestamp with time zone,
	"declined_reason" text,
	"visit_id" char(24),
	"appointment_id" char(24),
	"follow_up_required" boolean DEFAULT false NOT NULL,
	"follow_up_date" timestamp with time zone,
	"follow_up_notes" text,
	"follow_up_reminder_sent_at" timestamp with time zone,
	"escalation_sent_at" timestamp with time zone,
	"feedback_rating" integer,
	"feedback_comments" text,
	"feedback_submitted_by_id" char(24),
	"feedback_submitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "referrals_type_chk" CHECK ("referrals"."type" in ('doctor_to_doctor', 'patient_to_patient', 'external')),
	CONSTRAINT "referrals_urgency_chk" CHECK ("referrals"."urgency" in ('routine', 'urgent', 'stat')),
	CONSTRAINT "referrals_status_chk" CHECK ("referrals"."status" in ('pending', 'accepted', 'completed', 'declined', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "visit_attachments" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"position" integer NOT NULL,
	"filename" text NOT NULL,
	"content_type" text,
	"size" integer,
	"url" text,
	"grid_fs_id" char(24),
	"uploaded_by_id" char(24),
	"tenant_id" char(24),
	"upload_date" timestamp with time zone DEFAULT now() NOT NULL,
	"notes" text,
	"visit_id" char(24) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "visit_diagnoses" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"visit_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"code" text,
	"description" text,
	"primary" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "visit_imaging" (
	"visit_id" char(24) NOT NULL,
	"imaging_id" char(24) NOT NULL,
	CONSTRAINT "visit_imaging_visit_id_imaging_id_pk" PRIMARY KEY("visit_id","imaging_id")
);
--> statement-breakpoint
CREATE TABLE "visit_lab_results" (
	"visit_id" char(24) NOT NULL,
	"lab_result_id" char(24) NOT NULL,
	CONSTRAINT "visit_lab_results_visit_id_lab_result_id_pk" PRIMARY KEY("visit_id","lab_result_id")
);
--> statement-breakpoint
CREATE TABLE "visit_prescriptions" (
	"visit_id" char(24) NOT NULL,
	"prescription_id" char(24) NOT NULL,
	CONSTRAINT "visit_prescriptions_visit_id_prescription_id_pk" PRIMARY KEY("visit_id","prescription_id")
);
--> statement-breakpoint
CREATE TABLE "visit_procedures" (
	"visit_id" char(24) NOT NULL,
	"procedure_id" char(24) NOT NULL,
	CONSTRAINT "visit_procedures_visit_id_procedure_id_pk" PRIMARY KEY("visit_id","procedure_id")
);
--> statement-breakpoint
CREATE TABLE "visit_treatment_medications" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"visit_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"dosage" text,
	"frequency" text,
	"duration" text,
	"quantity" double precision,
	"instructions" text
);
--> statement-breakpoint
CREATE TABLE "visits" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"patient_id" char(24) NOT NULL,
	"visit_code" text,
	"date" timestamp with time zone DEFAULT now() NOT NULL,
	"provider_id" char(24),
	"content_author_id" char(24),
	"visit_type" text DEFAULT 'consultation' NOT NULL,
	"chief_complaint" text,
	"history_of_present_illness" text,
	"admitting_impression" text,
	"vitals" jsonb,
	"physical_exam" jsonb,
	"assessment" text,
	"plan" text,
	"soap_notes" jsonb,
	"treatment_plan_procedures" jsonb,
	"treatment_plan_lifestyle" jsonb,
	"treatment_plan_follow_up_date" timestamp with time zone,
	"treatment_plan_follow_up_instructions" text,
	"treatment_plan_follow_up_reminder_sent" boolean DEFAULT false,
	"digital_signature" jsonb,
	"notes" text,
	"follow_up_date" timestamp with time zone,
	"follow_up_reminder_sent" boolean DEFAULT false NOT NULL,
	"follow_up_reminder_claimed_at" timestamp with time zone,
	"follow_up_appointment_id" char(24),
	"feedback_requested" boolean DEFAULT false NOT NULL,
	"feedback_token" text,
	"status" text DEFAULT 'open' NOT NULL,
	"archived" boolean,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "visits_visit_type_chk" CHECK ("visits"."visit_type" in ('consultation', 'follow-up', 'checkup', 'emergency', 'teleconsult', 'vaccination')),
	CONSTRAINT "visits_status_chk" CHECK ("visits"."status" in ('draft', 'open', 'closed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "clinic_sponsorship_payments" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"sponsorship_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"order_id" text NOT NULL,
	"payment_id" text NOT NULL,
	"months" integer NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"paid_at" timestamp with time zone DEFAULT now() NOT NULL,
	"refunded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "clinic_sponsorships" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"rep_id" char(24) NOT NULL,
	"rep_user_id" char(24) NOT NULL,
	"initiated_by" text NOT NULL,
	"initiated_by_user_id" char(24) NOT NULL,
	"message" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"responded_at" timestamp with time zone,
	"responded_by_id" char(24),
	"ended_at" timestamp with time zone,
	"ended_by" text,
	"paid_through" timestamp with time zone,
	"reminder_sent_for" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clinic_sponsorships_status_chk" CHECK ("clinic_sponsorships"."status" in ('pending', 'accepted', 'declined', 'cancelled', 'ended')),
	CONSTRAINT "clinic_sponsorships_initiated_by_chk" CHECK ("clinic_sponsorships"."initiated_by" in ('clinic', 'rep')),
	CONSTRAINT "clinic_sponsorships_ended_by_chk" CHECK ("clinic_sponsorships"."ended_by" in ('clinic', 'rep'))
);
--> statement-breakpoint
CREATE TABLE "hmo_claim_batch_claims" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"batch_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"invoice_id" char(24) NOT NULL,
	"invoice_number" text,
	"patient_name" text,
	"member_id" text,
	"loa_number" text,
	"amount" numeric(12, 2) NOT NULL,
	"paid" numeric(12, 2) DEFAULT 0 NOT NULL,
	"withheld" numeric(12, 2) DEFAULT 0 NOT NULL,
	"suggested_withheld" numeric(12, 2) DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"denial_reason" text,
	CONSTRAINT "hmo_claim_batch_claims_status_chk" CHECK ("hmo_claim_batch_claims"."status" in ('pending', 'paid', 'short_paid', 'denied'))
);
--> statement-breakpoint
CREATE TABLE "hmo_claim_batch_remittances" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"batch_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"date" timestamp with time zone NOT NULL,
	"reference" text,
	"net" numeric(12, 2) DEFAULT 0 NOT NULL,
	"withheld" numeric(12, 2) DEFAULT 0 NOT NULL,
	"form_2307_received" boolean DEFAULT false NOT NULL,
	"recorded_by_id" char(24),
	"notes" text
);
--> statement-breakpoint
CREATE TABLE "hmo_claim_batches" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"hmo_id" char(24) NOT NULL,
	"hmo_name" text NOT NULL,
	"batch_number" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"total_claimed" numeric(12, 2) DEFAULT 0 NOT NULL,
	"submitted_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"notes" text,
	"posting_since" timestamp with time zone,
	"created_by_id" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hmo_claim_batches_status_chk" CHECK ("hmo_claim_batches"."status" in ('draft', 'submitted', 'partial', 'paid', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "hmos" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'hmo' NOT NULL,
	"code" text,
	"contact_name" text,
	"email" text,
	"phone" text,
	"address" text,
	"payment_terms_days" integer DEFAULT 30 NOT NULL,
	"withholding_services_rate" numeric(5, 2) DEFAULT 2 NOT NULL,
	"withholding_professional_rate" numeric(5, 2) DEFAULT 10 NOT NULL,
	"requires_loa" boolean DEFAULT true NOT NULL,
	"notes" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hmos_kind_chk" CHECK ("hmos"."kind" in ('hmo', 'insurer', 'company'))
);
--> statement-breakpoint
CREATE TABLE "invoice_discounts" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"invoice_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"reason" text,
	"id_number" text,
	"percentage" numeric(5, 2),
	"amount" numeric(12, 2),
	"applied_by_id" char(24),
	CONSTRAINT "invoice_discounts_type_chk" CHECK ("invoice_discounts"."type" in ('pwd', 'senior', 'membership', 'promotional', 'other'))
);
--> statement-breakpoint
CREATE TABLE "invoice_items" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"invoice_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"service_id" char(24),
	"code" text,
	"description" text,
	"category" text,
	"quantity" numeric(12, 3) DEFAULT 1 NOT NULL,
	"unit_price" numeric(12, 2) DEFAULT 0 NOT NULL,
	"total" numeric(12, 2) DEFAULT 0 NOT NULL,
	"vat_class" text,
	CONSTRAINT "invoice_items_vat_class_chk" CHECK ("invoice_items"."vat_class" in ('vatable', 'exempt', 'zero_rated'))
);
--> statement-breakpoint
CREATE TABLE "invoice_pay_links" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"invoice_id" char(24) NOT NULL,
	"checkout_id" text NOT NULL,
	"account_id" char(24) NOT NULL,
	"provider" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invoice_payment_claims" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"invoice_id" char(24) NOT NULL,
	"account_id" char(24),
	"method" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"reference_no" text NOT NULL,
	"payer_name" text,
	"note" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by_id" char(24),
	"reason" text,
	CONSTRAINT "invoice_payment_claims_method_chk" CHECK ("invoice_payment_claims"."method" in ('gcash', 'bank_transfer', 'other')),
	CONSTRAINT "invoice_payment_claims_status_chk" CHECK ("invoice_payment_claims"."status" in ('pending', 'confirmed', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "invoice_payments" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"invoice_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"method" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"date" timestamp with time zone DEFAULT now() NOT NULL,
	"receipt_no" text,
	"reference_no" text,
	"processed_by_id" char(24),
	"notes" text,
	"account_id" char(24),
	"refunded_at" timestamp with time zone,
	"refunded_amount" numeric(12, 2),
	CONSTRAINT "invoice_payments_method_chk" CHECK ("invoice_payments"."method" in ('cash', 'gcash', 'bank_transfer', 'card', 'check', 'insurance', 'hmo', 'philhealth', 'cwt', 'online', 'other'))
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"patient_id" char(24),
	"billed_to" jsonb,
	"visit_id" char(24),
	"invoice_number" text,
	"subtotal" numeric(12, 2),
	"professional_fee" numeric(12, 2) DEFAULT 0,
	"professional_fee_doctor_id" char(24),
	"professional_fee_type" text,
	"professional_fee_notes" text,
	"tax" numeric(12, 2),
	"total" numeric(12, 2),
	"tax_breakdown" jsonb,
	"philhealth_pin" text,
	"philhealth_relationship" text,
	"philhealth_member_name" text,
	"philhealth_case_rate_id" char(24),
	"philhealth_case_rate_code" text,
	"philhealth_case_rate_description" text,
	"philhealth_hci_amount" numeric(12, 2),
	"philhealth_pf_amount" numeric(12, 2),
	"philhealth_amount" numeric(12, 2),
	"philhealth_served_on" timestamp with time zone,
	"philhealth_status" text,
	"philhealth_claim_number" text,
	"philhealth_filed_at" timestamp with time zone,
	"philhealth_paid_at" timestamp with time zone,
	"philhealth_paid_amount" numeric(12, 2),
	"philhealth_withheld_amount" numeric(12, 2),
	"philhealth_note" text,
	"philhealth_returned_at" timestamp with time zone,
	"philhealth_denied_at" timestamp with time zone,
	"bir_serial_no" text,
	"bir_issued_at" timestamp with time zone,
	"bir_issued_by_id" char(24),
	"bir_lock_at" timestamp with time zone,
	"insurance_provider" text,
	"insurance_policy_number" text,
	"insurance_member_id" text,
	"insurance_coverage_type" text,
	"insurance_coverage_amount" numeric(12, 2),
	"insurance_claim_number" text,
	"insurance_status" text,
	"insurance_notes" text,
	"insurance_hmo_id" char(24),
	"insurance_loa_number" text,
	"insurance_loa_date" timestamp with time zone,
	"insurance_batch_id" char(24),
	"insurance_submitted_at" timestamp with time zone,
	"insurance_paid_amount" numeric(12, 2),
	"insurance_withheld_amount" numeric(12, 2),
	"insurance_denial_reason" text,
	"outstanding_balance" numeric(12, 2),
	"total_paid" numeric(12, 2),
	"status" text DEFAULT 'unpaid' NOT NULL,
	"archived" boolean,
	"archived_at" timestamp with time zone,
	"payment_reminders_sent" jsonb,
	"created_by_id" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_status_chk" CHECK ("invoices"."status" in ('unpaid', 'partial', 'paid', 'refunded')),
	CONSTRAINT "invoices_professional_fee_type_chk" CHECK ("invoices"."professional_fee_type" in ('consultation', 'procedure', 'reading', 'other')),
	CONSTRAINT "invoices_philhealth_relationship_chk" CHECK ("invoices"."philhealth_relationship" in ('member', 'dependent')),
	CONSTRAINT "invoices_philhealth_status_chk" CHECK ("invoices"."philhealth_status" in ('draft', 'filed', 'paid', 'part_paid', 'returned', 'denied')),
	CONSTRAINT "invoices_philhealth_required_chk" CHECK ("invoices"."philhealth_status" is null or ("invoices"."philhealth_pin" is not null and "invoices"."philhealth_case_rate_code" is not null and "invoices"."philhealth_served_on" is not null)),
	CONSTRAINT "invoices_insurance_coverage_type_chk" CHECK ("invoices"."insurance_coverage_type" in ('full', 'partial', 'co-pay')),
	CONSTRAINT "invoices_insurance_status_chk" CHECK ("invoices"."insurance_status" in ('pending', 'approved', 'rejected', 'paid'))
);
--> statement-breakpoint
CREATE TABLE "payment_accounts" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"owner_type" text NOT NULL,
	"doctor_id" char(24),
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"secret_key_enc" text,
	"webhook_secret_enc" text,
	"public_key" text,
	"secret_last4" text,
	"mode" text,
	"webhook_token" text NOT NULL,
	"manual" jsonb,
	"manual_qr_image" text,
	"verified_at" timestamp with time zone,
	"last_webhook_at" timestamp with time zone,
	"created_by_id" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_accounts_owner_type_chk" CHECK ("payment_accounts"."owner_type" in ('clinic', 'doctor')),
	CONSTRAINT "payment_accounts_provider_chk" CHECK ("payment_accounts"."provider" in ('paymongo', 'xendit', 'maya', 'manual_qr', 'bank_transfer')),
	CONSTRAINT "payment_accounts_mode_chk" CHECK ("payment_accounts"."mode" in ('live', 'test'))
);
--> statement-breakpoint
CREATE TABLE "philhealth_case_rates" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"code" text NOT NULL,
	"kind" text DEFAULT 'medical' NOT NULL,
	"description" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"hci_share" numeric(12, 2) DEFAULT 0 NOT NULL,
	"pf_share" numeric(12, 2) DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "philhealth_case_rates_kind_chk" CHECK ("philhealth_case_rates"."kind" in ('medical', 'procedure', 'package'))
);
--> statement-breakpoint
CREATE TABLE "platform_invoices" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"transaction_id" text,
	"serial_no" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"held_reason" text,
	"lock_at" timestamp with time zone,
	"plan" text NOT NULL,
	"billing_cycle" text NOT NULL,
	"months" integer,
	"sponsored_clinic" text,
	"paid_through" timestamp with time zone,
	"paid_at" timestamp with time zone NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"currency" text DEFAULT 'PHP' NOT NULL,
	"vatable_sales" numeric(12, 2) DEFAULT 0 NOT NULL,
	"vat_amount" numeric(12, 2) DEFAULT 0 NOT NULL,
	"seller" jsonb,
	"buyer" jsonb,
	"issued_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancelled_reason" text,
	"emailed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_invoices_status_chk" CHECK ("platform_invoices"."status" in ('pending', 'held', 'issued', 'cancelled')),
	CONSTRAINT "platform_invoices_billing_cycle_chk" CHECK ("platform_invoices"."billing_cycle" in ('monthly', 'yearly'))
);
--> statement-breakpoint
CREATE TABLE "subscription_orders" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"plan" text NOT NULL,
	"billing_cycle" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"currency" text DEFAULT 'PHP' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider" text DEFAULT 'paymongo',
	"gateway_id" text,
	"months" integer,
	"sponsorship_id" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscription_orders_billing_cycle_chk" CHECK ("subscription_orders"."billing_cycle" in ('monthly', 'yearly')),
	CONSTRAINT "subscription_orders_status_chk" CHECK ("subscription_orders"."status" in ('pending', 'processing', 'completed', 'failed')),
	CONSTRAINT "subscription_orders_provider_chk" CHECK ("subscription_orders"."provider" in ('paypal', 'paymongo'))
);
--> statement-breakpoint
CREATE TABLE "inventory_items" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"medicine_id" char(24),
	"name" text NOT NULL,
	"category" text NOT NULL,
	"sku" text,
	"quantity" numeric(12, 3) DEFAULT 0 NOT NULL,
	"unit" text DEFAULT 'pieces',
	"reorder_level" numeric(12, 3) DEFAULT 10,
	"reorder_quantity" numeric(12, 3) DEFAULT 50,
	"unit_cost" numeric(12, 2) DEFAULT 0,
	"supplier" text,
	"expiry_date" timestamp with time zone,
	"expiry_alerts_sent" integer[],
	"expiry_alerts_for" timestamp with time zone,
	"stock_alert_status" text,
	"location" text,
	"notes" text,
	"last_restocked" timestamp with time zone,
	"last_restocked_by_id" char(24),
	"status" text DEFAULT 'in-stock' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_items_category_chk" CHECK ("inventory_items"."category" in ('medicine', 'supply', 'equipment', 'other')),
	CONSTRAINT "inventory_items_status_chk" CHECK ("inventory_items"."status" in ('in-stock', 'low-stock', 'out-of-stock', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "inventory_movements" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"item_id" char(24) NOT NULL,
	"type" text NOT NULL,
	"change" numeric(12, 3) NOT NULL,
	"quantity_after" numeric(12, 3) NOT NULL,
	"reason_code" text,
	"reason" text,
	"unit_cost" numeric(12, 2),
	"supplier" text,
	"reference" text,
	"batch_expiry" timestamp with time zone,
	"prescription_id" char(24),
	"prescription_code" text,
	"performed_by_id" char(24),
	"performed_by_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_movements_type_chk" CHECK ("inventory_movements"."type" in ('opening', 'restock', 'adjustment', 'count', 'dispense', 'dispense-reversal')),
	CONSTRAINT "inventory_movements_reason_code_chk" CHECK ("inventory_movements"."reason_code" in ('used', 'damaged', 'expired', 'returned', 'found', 'other'))
);
--> statement-breakpoint
CREATE TABLE "medicines" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"name" text NOT NULL,
	"generic_name" text,
	"brand_names" text[],
	"form" text NOT NULL,
	"strength" text NOT NULL,
	"unit" text NOT NULL,
	"route" text NOT NULL,
	"category" text NOT NULL,
	"indications" text[],
	"contraindications" text[],
	"side_effects" text[],
	"dosage_ranges" jsonb,
	"standard_dosage" text,
	"standard_frequency" text,
	"duration" text,
	"requires_prescription" boolean DEFAULT true NOT NULL,
	"controlled_substance" boolean DEFAULT false,
	"schedule" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "medicines_form_chk" CHECK ("medicines"."form" in ('tablet', 'capsule', 'syrup', 'injection', 'cream', 'drops', 'inhaler', 'other')),
	CONSTRAINT "medicines_route_chk" CHECK ("medicines"."route" in ('oral', 'iv', 'im', 'topical', 'inhalation', 'ophthalmic', 'otic', 'other'))
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"user_id" char(24) NOT NULL,
	"medical_representative_id" char(24),
	"name" text NOT NULL,
	"category" text NOT NULL,
	"manufacturer" text NOT NULL,
	"description" text NOT NULL,
	"dosage" text,
	"strength" text,
	"packaging" text NOT NULL,
	"pack_size" jsonb,
	"expiry_date" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"specifications" text[] DEFAULT '{}'::text[] NOT NULL,
	"expiry_alert_sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "products_status_chk" CHECK ("products"."status" in ('active', 'discontinued', 'inactive'))
);
--> statement-breakpoint
CREATE TABLE "services" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"category" text NOT NULL,
	"type" text,
	"unit_price" numeric(12, 2) NOT NULL,
	"unit" text DEFAULT 'per service',
	"duration" integer,
	"requires_doctor" boolean DEFAULT false,
	"vat_class" text DEFAULT 'vatable',
	"active" boolean DEFAULT true NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "services_tenant_code_uq" UNIQUE NULLS NOT DISTINCT("tenant_id","code"),
	CONSTRAINT "services_category_chk" CHECK ("services"."category" in ('consultation', 'procedure', 'laboratory', 'imaging', 'medication', 'other')),
	CONSTRAINT "services_vat_class_chk" CHECK ("services"."vat_class" in ('vatable', 'exempt', 'zero_rated'))
);
--> statement-breakpoint
CREATE TABLE "medical_representative_payments" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"rep_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"payment_id" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"billing_cycle" text NOT NULL,
	"plan" text,
	"paid_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "medical_representative_payments_rep_payment_uq" UNIQUE("rep_id","payment_id"),
	CONSTRAINT "medical_representative_payments_billing_cycle_chk" CHECK ("medical_representative_payments"."billing_cycle" in ('monthly', 'yearly')),
	CONSTRAINT "medical_representative_payments_plan_chk" CHECK ("medical_representative_payments"."plan" in ('standard', 'pro'))
);
--> statement-breakpoint
CREATE TABLE "medical_representative_visit_products" (
	"visit_id" char(24) NOT NULL,
	"product_id" char(24) NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "medical_representative_visit_products_visit_id_product_id_pk" PRIMARY KEY("visit_id","product_id")
);
--> statement-breakpoint
CREATE TABLE "medical_representative_visits" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"user_id" char(24) NOT NULL,
	"medical_representative_id" char(24),
	"clinic_id" char(24),
	"linked_clinic_id" char(24),
	"clinic_name" text NOT NULL,
	"clinic_location" text NOT NULL,
	"purpose" text NOT NULL,
	"date" timestamp with time zone NOT NULL,
	"time" text NOT NULL,
	"duration" integer DEFAULT 60,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"notes" text,
	"clinic_note" text,
	"responded_by" char(24),
	"responded_at" timestamp with time zone,
	"checked_in_at" timestamp with time zone,
	"checked_in_by" char(24),
	"cancelled_by" text,
	"reminder_sent_at" timestamp with time zone,
	"ai_brief" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "medical_representative_visits_status_chk" CHECK ("medical_representative_visits"."status" in ('requested', 'scheduled', 'declined', 'completed', 'cancelled', 'no-show')),
	CONSTRAINT "medical_representative_visits_cancelled_by_chk" CHECK ("medical_representative_visits"."cancelled_by" in ('rep', 'clinic'))
);
--> statement-breakpoint
CREATE TABLE "medical_representatives" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"user_id" char(24),
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text NOT NULL,
	"phone_verified_at" timestamp with time zone,
	"activation_token_hash" text,
	"activation_token_expires_at" timestamp with time zone,
	"activation_checkout_id" text,
	"company" text NOT NULL,
	"territory" text,
	"products" text[],
	"availability" jsonb,
	"availability_overrides" jsonb,
	"internal_notes" jsonb,
	"performance_total_visits" integer DEFAULT 0,
	"performance_completed_visits" integer DEFAULT 0,
	"performance_cancelled_visits" integer DEFAULT 0,
	"performance_last_updated" timestamp with time zone DEFAULT now(),
	"title" text,
	"bio" text,
	"status" text DEFAULT 'inactive' NOT NULL,
	"invite_deferred" boolean,
	"is_activated" boolean DEFAULT false NOT NULL,
	"activation_date" timestamp with time zone,
	"payment_status" text DEFAULT 'pending' NOT NULL,
	"payment_date" timestamp with time zone,
	"payment_amount" numeric(12, 2),
	"payment_method" text,
	"payment_reference" text,
	"subscription_billing_cycle" text DEFAULT 'monthly',
	"subscription_plan" text,
	"subscription_expires_at" timestamp with time zone,
	"subscription_last_payment_id" text,
	"team_id" char(24),
	"team_invite_team_id" char(24),
	"team_invite_invited_by" char(24),
	"team_invite_invited_at" timestamp with time zone,
	"last_login" timestamp with time zone,
	"profile_image" text,
	"notifications_enabled" boolean DEFAULT true,
	"email_notifications" boolean DEFAULT true,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "medical_representatives_status_chk" CHECK ("medical_representatives"."status" in ('active', 'inactive', 'on-leave')),
	CONSTRAINT "medical_representatives_payment_status_chk" CHECK ("medical_representatives"."payment_status" in ('pending', 'completed', 'failed', 'refunded')),
	CONSTRAINT "medical_representatives_payment_amount_chk" CHECK ("medical_representatives"."payment_amount" >= 0),
	CONSTRAINT "medical_representatives_subscription_billing_cycle_chk" CHECK ("medical_representatives"."subscription_billing_cycle" in ('monthly', 'yearly')),
	CONSTRAINT "medical_representatives_subscription_plan_chk" CHECK ("medical_representatives"."subscription_plan" in ('standard', 'pro'))
);
--> statement-breakpoint
CREATE TABLE "rep_access_requests" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"medical_representative_id" char(24) NOT NULL,
	"user_id" char(24) NOT NULL,
	"rep_name" text NOT NULL,
	"rep_company" text,
	"message" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"clinic_note" text,
	"responded_at" timestamp with time zone,
	"responded_by" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rep_access_requests_status_chk" CHECK ("rep_access_requests"."status" in ('pending', 'approved', 'declined', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "rep_ai_usages" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"user_id" char(24) NOT NULL,
	"month" text NOT NULL,
	"actions" integer DEFAULT 0 NOT NULL,
	"by_feature" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rep_ai_usages_month_format_chk" CHECK ("rep_ai_usages"."month" ~ '^[0-9]{4}-[0-9]{2}$'),
	CONSTRAINT "rep_ai_usages_actions_chk" CHECK ("rep_ai_usages"."actions" >= 0)
);
--> statement-breakpoint
CREATE TABLE "rep_app_signups" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"fields" jsonb NOT NULL,
	"phone_e164" text NOT NULL,
	"email_code_hash" text NOT NULL,
	"email_code_expires_at" timestamp with time zone NOT NULL,
	"email_code_attempts" integer DEFAULT 0 NOT NULL,
	"email_verified_at" timestamp with time zone,
	"phone_verified_at" timestamp with time zone,
	"decoy" boolean,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rep_deliveries" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"user_id" char(24) NOT NULL,
	"medical_representative_id" char(24),
	"rep_name" text NOT NULL,
	"rep_company" text,
	"clinic_id" char(24) NOT NULL,
	"clinic_name" text NOT NULL,
	"visit_id" char(24) NOT NULL,
	"kind" text NOT NULL,
	"note" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"clinic_note" text,
	"responded_at" timestamp with time zone,
	"responded_by" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rep_deliveries_kind_chk" CHECK ("rep_deliveries"."kind" in ('sample', 'delivery')),
	CONSTRAINT "rep_deliveries_status_chk" CHECK ("rep_deliveries"."status" in ('pending', 'received', 'rejected', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "rep_delivery_lines" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"delivery_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"product_id" char(24) NOT NULL,
	"product_name" text NOT NULL,
	"strength" text,
	"quantity" integer NOT NULL,
	"unit" text NOT NULL,
	"lot_number" text,
	"expiry_date" timestamp with time zone,
	"pack_size" jsonb,
	"received_quantity" integer,
	"units_per_pack" integer,
	"stock_quantity" integer,
	"inventory_item_id" char(24),
	CONSTRAINT "rep_delivery_lines_quantity_chk" CHECK ("rep_delivery_lines"."quantity" >= 1),
	CONSTRAINT "rep_delivery_lines_received_quantity_chk" CHECK ("rep_delivery_lines"."received_quantity" >= 0),
	CONSTRAINT "rep_delivery_lines_units_per_pack_chk" CHECK ("rep_delivery_lines"."units_per_pack" >= 1),
	CONSTRAINT "rep_delivery_lines_stock_quantity_chk" CHECK ("rep_delivery_lines"."stock_quantity" >= 0)
);
--> statement-breakpoint
CREATE TABLE "rep_referral_codes" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"rep_id" char(24) NOT NULL,
	"source" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"label" text,
	"max_uses" integer,
	"uses" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rep_referral_codes_source_chk" CHECK ("rep_referral_codes"."source" in ('rep', 'platform')),
	CONSTRAINT "rep_referral_codes_status_chk" CHECK ("rep_referral_codes"."status" in ('active', 'disabled')),
	CONSTRAINT "rep_referral_codes_code_format_chk" CHECK ("rep_referral_codes"."code" ~ '^[A-Z0-9][A-Z0-9-]{2,22}[A-Z0-9]$'),
	CONSTRAINT "rep_referral_codes_max_uses_chk" CHECK ("rep_referral_codes"."max_uses" >= 1),
	CONSTRAINT "rep_referral_codes_uses_chk" CHECK ("rep_referral_codes"."uses" >= 0)
);
--> statement-breakpoint
CREATE TABLE "rep_stock_links" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"product_id" char(24) NOT NULL,
	"delivery_unit" text NOT NULL,
	"inventory_item_id" char(24) NOT NULL,
	"units_per_pack" integer NOT NULL,
	"updated_by" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rep_stock_links_units_per_pack_chk" CHECK ("rep_stock_links"."units_per_pack" >= 1)
);
--> statement-breakpoint
CREATE TABLE "rep_team_managers" (
	"team_id" char(24) NOT NULL,
	"user_id" char(24) NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "rep_team_managers_team_id_user_id_pk" PRIMARY KEY("team_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "rep_team_payments" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"team_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"payment_id" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"seats" integer NOT NULL,
	"billing_cycle" text NOT NULL,
	"paid_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rep_team_payments_team_payment_uq" UNIQUE("team_id","payment_id"),
	CONSTRAINT "rep_team_payments_billing_cycle_chk" CHECK ("rep_team_payments"."billing_cycle" in ('monthly', 'yearly'))
);
--> statement-breakpoint
CREATE TABLE "rep_teams" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"subscription_seats" integer DEFAULT 0,
	"subscription_billing_cycle" text DEFAULT 'monthly',
	"subscription_expires_at" timestamp with time zone,
	"subscription_last_payment_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rep_teams_subscription_seats_chk" CHECK ("rep_teams"."subscription_seats" >= 0),
	CONSTRAINT "rep_teams_subscription_billing_cycle_chk" CHECK ("rep_teams"."subscription_billing_cycle" in ('monthly', 'yearly'))
);
--> statement-breakpoint
CREATE TABLE "rep_tenants" (
	"rep_id" char(24) NOT NULL,
	"tenant_id" char(24) NOT NULL,
	CONSTRAINT "rep_tenants_rep_id_tenant_id_pk" PRIMARY KEY("rep_id","tenant_id")
);
--> statement-breakpoint
CREATE TABLE "conversation_members" (
	"conversation_id" char(24) NOT NULL,
	"user_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"unread" integer DEFAULT 0 NOT NULL,
	"last_read_at" timestamp with time zone,
	"cleared_at" timestamp with time zone,
	"hidden" boolean DEFAULT false NOT NULL,
	CONSTRAINT "conversation_members_conversation_id_user_id_pk" PRIMARY KEY("conversation_id","user_id"),
	CONSTRAINT "conversation_members_unread_chk" CHECK ("conversation_members"."unread" >= 0)
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"kind" text,
	"member_key" text NOT NULL,
	"support_unread" integer,
	"support_last_read_at" timestamp with time zone,
	"last_message_body" text,
	"last_message_sender_id" char(24),
	"last_message_created_at" timestamp with time zone,
	"last_message_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_kind_chk" CHECK ("conversations"."kind" in ('direct', 'support')),
	CONSTRAINT "conversations_support_unread_chk" CHECK ("conversations"."support_unread" >= 0)
);
--> statement-breakpoint
CREATE TABLE "message_hidden_for" (
	"message_id" char(24) NOT NULL,
	"user_id" char(24) NOT NULL,
	CONSTRAINT "message_hidden_for_message_id_user_id_pk" PRIMARY KEY("message_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"conversation_id" char(24) NOT NULL,
	"sender_id" char(24),
	"from_support" boolean,
	"support_agent_email" text,
	"broadcast_id" char(24),
	"body" text NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_sender_chk" CHECK ("messages"."sender_id" is not null or "messages"."from_support" is true)
);
--> statement-breakpoint
CREATE TABLE "notification_preferences" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"user_id" char(24) NOT NULL,
	"paused_until" timestamp with time zone,
	"quiet_hours" jsonb DEFAULT '{"enabled":false,"start":"22:00","end":"07:00","timezone":"Asia/Manila"}'::jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"user_id" char(24) NOT NULL,
	"type" text NOT NULL,
	"priority" text DEFAULT 'normal',
	"title" text NOT NULL,
	"message" text NOT NULL,
	"related_entity" jsonb,
	"action_url" text,
	"read" boolean DEFAULT false,
	"read_at" timestamp with time zone,
	"sender" jsonb,
	"metadata" jsonb,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_type_chk" CHECK ("notifications"."type" in ('appointment', 'visit', 'prescription', 'lab_result', 'invoice', 'reminder', 'system', 'broadcast', 'visit_followup_reminder', 'membership_expiry_reminder', 'referral_followup_reminder', 'referral_escalation', 'patient_reengagement', 'message', 'announcement', 'support')),
	CONSTRAINT "notifications_priority_chk" CHECK ("notifications"."priority" in ('low', 'normal', 'high', 'urgent'))
);
--> statement-breakpoint
CREATE TABLE "platform_announcement_tenants" (
	"platform_announcement_id" char(24) NOT NULL,
	"tenant_id" char(24) NOT NULL,
	CONSTRAINT "platform_announcement_tenants_platform_announcement_id_tenant_id_pk" PRIMARY KEY("platform_announcement_id","tenant_id")
);
--> statement-breakpoint
CREATE TABLE "platform_announcements" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"message" text NOT NULL,
	"priority" text DEFAULT 'normal',
	"audience" text NOT NULL,
	"action_url" text,
	"sent_by_email" text NOT NULL,
	"clinics" integer DEFAULT 0,
	"recipients" integer DEFAULT 0,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_announcements_priority_chk" CHECK ("platform_announcements"."priority" in ('normal', 'high', 'urgent')),
	CONSTRAINT "platform_announcements_audience_chk" CHECK ("platform_announcements"."audience" in ('admins', 'all-staff'))
);
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"user_id" char(24) NOT NULL,
	"endpoint" text NOT NULL,
	"keys" jsonb NOT NULL,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sms_messages" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"patient_id" char(24),
	"template" text NOT NULL,
	"category" text NOT NULL,
	"phone_masked" text NOT NULL,
	"segments" integer DEFAULT 1,
	"sid" text,
	"status" text DEFAULT 'sent',
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sms_messages_category_chk" CHECK ("sms_messages"."category" in ('auth', 'transactional', 'promotional')),
	CONSTRAINT "sms_messages_status_chk" CHECK ("sms_messages"."status" in ('sent', 'failed', 'undelivered'))
);
--> statement-breakpoint
CREATE TABLE "sms_preferences" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"phone_e164" text NOT NULL,
	"tenant_id" char(24),
	"opted_out" boolean DEFAULT false,
	"promo_opt_in" boolean DEFAULT false,
	"source" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sms_preferences_phone_tenant_uq" UNIQUE NULLS NOT DISTINCT("phone_e164","tenant_id"),
	CONSTRAINT "sms_preferences_source_chk" CHECK ("sms_preferences"."source" in ('link', 'staff', 'app', 'reply', 'booking', 'registration'))
);
--> statement-breakpoint
CREATE TABLE "sms_usage" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"month" text NOT NULL,
	"segments" integer DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "support_broadcast_tenants" (
	"support_broadcast_id" char(24) NOT NULL,
	"tenant_id" char(24) NOT NULL,
	CONSTRAINT "support_broadcast_tenants_support_broadcast_id_tenant_id_pk" PRIMARY KEY("support_broadcast_id","tenant_id")
);
--> statement-breakpoint
CREATE TABLE "support_broadcasts" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"body" text NOT NULL,
	"audience" text NOT NULL,
	"sent_by_email" text NOT NULL,
	"clinics" integer DEFAULT 0,
	"recipients" integer DEFAULT 0,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_broadcasts_audience_chk" CHECK ("support_broadcasts"."audience" in ('admins', 'all-staff'))
);
--> statement-breakpoint
CREATE TABLE "support_request_replies" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"support_request_id" char(24) NOT NULL,
	"position" integer NOT NULL,
	"author_type" text NOT NULL,
	"author_email" text NOT NULL,
	"message" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_request_replies_author_type_chk" CHECK ("support_request_replies"."author_type" in ('platform', 'requester'))
);
--> statement-breakpoint
CREATE TABLE "support_requests" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"user_id" char(24),
	"email" text,
	"phone" text,
	"patient_id" char(24),
	"kind" text,
	"subject" text NOT NULL,
	"category" text DEFAULT 'general',
	"message" text NOT NULL,
	"status" text DEFAULT 'open',
	"source" text,
	"last_activity_at" timestamp with time zone,
	"last_reply_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_requests_kind_chk" CHECK ("support_requests"."kind" in ('account-deletion')),
	CONSTRAINT "support_requests_category_chk" CHECK ("support_requests"."category" in ('general', 'technical', 'billing', 'account', 'onboarding', 'other')),
	CONSTRAINT "support_requests_status_chk" CHECK ("support_requests"."status" in ('open', 'in-progress', 'resolved', 'closed')),
	CONSTRAINT "support_requests_source_chk" CHECK ("support_requests"."source" in ('clinic', 'medical-rep', 'patient')),
	CONSTRAINT "support_requests_last_reply_by_chk" CHECK ("support_requests"."last_reply_by" in ('platform', 'requester'))
);
--> statement-breakpoint
CREATE TABLE "audit_log_archives" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"month" text NOT NULL,
	"pathname" text NOT NULL,
	"url" text NOT NULL,
	"entries" integer NOT NULL,
	"bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"first_at" timestamp with time zone NOT NULL,
	"last_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"user_id" char(24),
	"user_email" text,
	"user_role" text,
	"action" text NOT NULL,
	"resource" text NOT NULL,
	"resource_id" char(24),
	"ip_address" text,
	"user_agent" text,
	"request_method" text,
	"request_path" text,
	"changes" jsonb,
	"description" text,
	"metadata" jsonb,
	"success" boolean DEFAULT true NOT NULL,
	"error_message" text,
	"is_sensitive" boolean DEFAULT false,
	"data_subject" char(24),
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_logs_action_chk" CHECK ("audit_logs"."action" in ('create', 'read', 'update', 'delete', 'login', 'logout', 'export', 'print', 'download', 'view', 'access_denied', 'password_change', 'permission_change', 'backup', 'restore', 'data_export', 'data_deletion')),
	CONSTRAINT "audit_logs_resource_chk" CHECK ("audit_logs"."resource" in ('patient', 'visit', 'appointment', 'prescription', 'lab_result', 'invoice', 'document', 'user', 'doctor', 'room', 'service', 'notification', 'referral', 'membership', 'staff', 'medicine', 'settings', 'system', 'hmo', 'hmo_claim', 'philhealth', 'clinical_template', 'message', 'report', 'inventory'))
);
--> statement-breakpoint
CREATE TABLE "backup_records" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24),
	"created_by" char(24) NOT NULL,
	"created_by_email" text,
	"label" text,
	"status" text DEFAULT 'pending',
	"collections" text[],
	"total_documents" integer DEFAULT 0,
	"counts" jsonb,
	"size_bytes" integer DEFAULT 0,
	"version" text DEFAULT '1.0',
	"data" jsonb NOT NULL,
	"error_message" text,
	"restored_at" timestamp with time zone,
	"restored_by" char(24),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "backup_records_status_chk" CHECK ("backup_records"."status" in ('pending', 'completed', 'failed', 'restoring'))
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"user_id" char(24) NOT NULL,
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"state" text NOT NULL,
	"status_code" integer,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now(),
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "idempotency_keys_state_chk" CHECK ("idempotency_keys"."state" in ('pending', 'done'))
);
--> statement-breakpoint
CREATE TABLE "otp_challenges" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"phone_e164" text NOT NULL,
	"purpose" text,
	"patient_id" char(24),
	"tenant_id" char(24),
	"provider" text NOT NULL,
	"code_hash" text,
	"attempts" integer DEFAULT 0,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "otp_challenges_scope_chk" CHECK ("otp_challenges"."scope" in ('patient', 'emcr', 'public', 'medrep-signup', 'medrep-login')),
	CONSTRAINT "otp_challenges_provider_chk" CHECK ("otp_challenges"."provider" in ('local', 'verify'))
);
--> statement-breakpoint
CREATE TABLE "platform_nonces" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"jti" text NOT NULL,
	"purpose" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "platform_nonces_purpose_chk" CHECK ("platform_nonces"."purpose" in ('platform-login', 'view-as'))
);
--> statement-breakpoint
CREATE TABLE "platform_settings" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets" jsonb,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_settings_key_chk" CHECK ("platform_settings"."key" in ('billing-issuer', 'paymongo', 'pricing', 'fees', 'sponsorship'))
);
--> statement-breakpoint
CREATE TABLE "refresh_tokens" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"family" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" char(24) NOT NULL,
	"session_version" integer DEFAULT 0,
	"scope_tenant_id" char(24),
	"scope_account_id" char(24),
	"scope_rel" text,
	"scope_account_version" integer,
	"scope_password_change" boolean,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refresh_tokens_subject_type_chk" CHECK ("refresh_tokens"."subject_type" in ('patient', 'user')),
	CONSTRAINT "refresh_tokens_scope_rel_chk" CHECK ("refresh_tokens"."scope_rel" in ('guardian'))
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"endpoint_id" char(24) NOT NULL,
	"event_id" text NOT NULL,
	"event" text NOT NULL,
	"body" text NOT NULL,
	"status" text DEFAULT 'pending',
	"attempts" integer DEFAULT 0,
	"next_attempt_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"response_status" integer,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_deliveries_status_chk" CHECK ("webhook_deliveries"."status" in ('pending', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "webhook_endpoints" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"tenant_id" char(24) NOT NULL,
	"url" text NOT NULL,
	"description" text,
	"events" text[] DEFAULT '{}'::text[] NOT NULL,
	"secret_enc" text NOT NULL,
	"enabled" boolean DEFAULT true,
	"consecutive_failures" integer DEFAULT 0,
	"disabled_reason" text,
	"created_by" char(24),
	"created_by_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_endpoints_events_chk" CHECK ("webhook_endpoints"."events" <@ array['patient.created', 'appointment.created', 'appointment.status_changed', 'invoice.paid']::text[])
);
--> statement-breakpoint
ALTER TABLE "accountants" ADD CONSTRAINT "accountants_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admins" ADD CONSTRAINT "admins_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doctor_internal_notes" ADD CONSTRAINT "doctor_internal_notes_doctor_id_doctors_id_fk" FOREIGN KEY ("doctor_id") REFERENCES "public"."doctors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doctor_internal_notes" ADD CONSTRAINT "doctor_internal_notes_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doctors" ADD CONSTRAINT "doctors_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doctors" ADD CONSTRAINT "doctors_specialization_id_specializations_id_fk" FOREIGN KEY ("specialization_id") REFERENCES "public"."specializations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_technologists" ADD CONSTRAINT "medical_technologists_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_referrals" ADD CONSTRAINT "membership_referrals_membership_id_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."memberships"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_referrals" ADD CONSTRAINT "membership_referrals_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_transactions" ADD CONSTRAINT "membership_transactions_membership_id_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."memberships"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_transactions" ADD CONSTRAINT "membership_transactions_performed_by_id_users_id_fk" FOREIGN KEY ("performed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_referred_by_id_patients_id_fk" FOREIGN KEY ("referred_by_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nurses" ADD CONSTRAINT "nurses_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permissions" ADD CONSTRAINT "permissions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permissions" ADD CONSTRAINT "permissions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permissions" ADD CONSTRAINT "permissions_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receptionists" ADD CONSTRAINT "receptionists_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "public"."permissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settings_display_ad_files" ADD CONSTRAINT "settings_display_ad_files_settings_id_settings_id_fk" FOREIGN KEY ("settings_id") REFERENCES "public"."settings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff" ADD CONSTRAINT "staff_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_payments" ADD CONSTRAINT "tenant_payments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_payments" ADD CONSTRAINT "tenant_payments_sponsorship_id_clinic_sponsorships_id_fk" FOREIGN KEY ("sponsorship_id") REFERENCES "public"."clinic_sponsorships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_referral_code_id_rep_referral_codes_id_fk" FOREIGN KEY ("referral_code_id") REFERENCES "public"."rep_referral_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_referral_rep_id_medical_representatives_id_fk" FOREIGN KEY ("referral_rep_id") REFERENCES "public"."medical_representatives"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_sponsor_sponsorship_id_clinic_sponsorships_id_fk" FOREIGN KEY ("sponsor_sponsorship_id") REFERENCES "public"."clinic_sponsorships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_sponsor_rep_id_medical_representatives_id_fk" FOREIGN KEY ("sponsor_rep_id") REFERENCES "public"."medical_representatives"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_permissions" ADD CONSTRAINT "user_permissions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_permissions" ADD CONSTRAINT "user_permissions_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "public"."permissions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_staff_info_id_staff_id_fk" FOREIGN KEY ("staff_info_id") REFERENCES "public"."staff"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_admin_profile_id_admins_id_fk" FOREIGN KEY ("admin_profile_id") REFERENCES "public"."admins"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_doctor_profile_id_doctors_id_fk" FOREIGN KEY ("doctor_profile_id") REFERENCES "public"."doctors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_nurse_profile_id_nurses_id_fk" FOREIGN KEY ("nurse_profile_id") REFERENCES "public"."nurses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_receptionist_profile_id_receptionists_id_fk" FOREIGN KEY ("receptionist_profile_id") REFERENCES "public"."receptionists"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_accountant_profile_id_accountants_id_fk" FOREIGN KEY ("accountant_profile_id") REFERENCES "public"."accountants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_medical_representative_profile_id_medical_representatives_id_fk" FOREIGN KEY ("medical_representative_profile_id") REFERENCES "public"."medical_representatives"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_medical_technologist_profile_id_medical_technologists_id_fk" FOREIGN KEY ("medical_technologist_profile_id") REFERENCES "public"."medical_technologists"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activation_codes" ADD CONSTRAINT "activation_codes_batch_id_voucher_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."voucher_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activation_codes" ADD CONSTRAINT "activation_codes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activation_codes" ADD CONSTRAINT "activation_codes_redeemed_by_id_emcr_accounts_id_fk" FOREIGN KEY ("redeemed_by_id") REFERENCES "public"."emcr_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_access_requests" ADD CONSTRAINT "emcr_access_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_access_requests" ADD CONSTRAINT "emcr_access_requests_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_access_requests" ADD CONSTRAINT "emcr_access_requests_account_id_emcr_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."emcr_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_access_requests" ADD CONSTRAINT "emcr_access_requests_decided_by_id_users_id_fk" FOREIGN KEY ("decided_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_account_dependents" ADD CONSTRAINT "emcr_account_dependents_account_id_emcr_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."emcr_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_account_dependents" ADD CONSTRAINT "emcr_account_dependents_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_account_dependents" ADD CONSTRAINT "emcr_account_dependents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_accounts" ADD CONSTRAINT "emcr_accounts_self_patient_id_patients_id_fk" FOREIGN KEY ("self_patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_accounts" ADD CONSTRAINT "emcr_accounts_password_tenant_id_tenants_id_fk" FOREIGN KEY ("password_tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_invite_dependents" ADD CONSTRAINT "emcr_invite_dependents_invite_id_emcr_invites_id_fk" FOREIGN KEY ("invite_id") REFERENCES "public"."emcr_invites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_invite_dependents" ADD CONSTRAINT "emcr_invite_dependents_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_invites" ADD CONSTRAINT "emcr_invites_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_invites" ADD CONSTRAINT "emcr_invites_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_invites" ADD CONSTRAINT "emcr_invites_issued_by_id_users_id_fk" FOREIGN KEY ("issued_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emcr_invites" ADD CONSTRAINT "emcr_invites_used_by_account_id_emcr_accounts_id_fk" FOREIGN KEY ("used_by_account_id") REFERENCES "public"."emcr_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "health_summary_share_links" ADD CONSTRAINT "health_summary_share_links_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "health_summary_share_links" ADD CONSTRAINT "health_summary_share_links_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "health_summary_share_links" ADD CONSTRAINT "health_summary_share_links_shared_by_id_patients_id_fk" FOREIGN KEY ("shared_by_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "health_summary_share_links" ADD CONSTRAINT "health_summary_share_links_account_id_emcr_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."emcr_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_devices" ADD CONSTRAINT "mobile_devices_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_devices" ADD CONSTRAINT "mobile_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_devices" ADD CONSTRAINT "mobile_devices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_attachments" ADD CONSTRAINT "patient_attachments_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_attachments" ADD CONSTRAINT "patient_attachments_uploaded_by_id_users_id_fk" FOREIGN KEY ("uploaded_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_attachments" ADD CONSTRAINT "patient_attachments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_guardians" ADD CONSTRAINT "patient_guardians_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_guardians" ADD CONSTRAINT "patient_guardians_guardian_patient_id_patients_id_fk" FOREIGN KEY ("guardian_patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_guardians" ADD CONSTRAINT "patient_guardians_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_guardians" ADD CONSTRAINT "patient_guardians_added_by_id_users_id_fk" FOREIGN KEY ("added_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_messages" ADD CONSTRAINT "patient_messages_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_messages" ADD CONSTRAINT "patient_messages_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_notes" ADD CONSTRAINT "patient_notes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_notes" ADD CONSTRAINT "patient_notes_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_notes" ADD CONSTRAINT "patient_notes_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_pre_existing_conditions" ADD CONSTRAINT "patient_pre_existing_conditions_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_tenants" ADD CONSTRAINT "patient_tenants_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_tenants" ADD CONSTRAINT "patient_tenants_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_login_qr_tenant_id_tenants_id_fk" FOREIGN KEY ("login_qr_tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_password_tenant_id_tenants_id_fk" FOREIGN KEY ("password_tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "surveys" ADD CONSTRAINT "surveys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "surveys" ADD CONSTRAINT "surveys_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "surveys" ADD CONSTRAINT "surveys_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voucher_batches" ADD CONSTRAINT "voucher_batches_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_doctor_id_doctors_id_fk" FOREIGN KEY ("doctor_id") REFERENCES "public"."doctors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_filled_appointment_id_appointments_id_fk" FOREIGN KEY ("filled_appointment_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_doctor_id_doctors_id_fk" FOREIGN KEY ("doctor_id") REFERENCES "public"."doctors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_provider_id_users_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_queue_id_queues_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."queues"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_recurring_parent_id_appointments_id_fk" FOREIGN KEY ("recurring_parent_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_waitlist_filled_by_id_appointments_id_fk" FOREIGN KEY ("waitlist_filled_by_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinical_templates" ADD CONSTRAINT "clinical_templates_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinical_templates" ADD CONSTRAINT "clinical_templates_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_requests" ADD CONSTRAINT "document_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_requests" ADD CONSTRAINT "document_requests_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_requests" ADD CONSTRAINT "document_requests_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_requests" ADD CONSTRAINT "document_requests_abstract_author_id_users_id_fk" FOREIGN KEY ("abstract_author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_requests" ADD CONSTRAINT "document_requests_decided_by_id_users_id_fk" FOREIGN KEY ("decided_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_seals" ADD CONSTRAINT "document_seals_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_seals" ADD CONSTRAINT "document_seals_issued_by_id_users_id_fk" FOREIGN KEY ("issued_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_seals" ADD CONSTRAINT "document_seals_revoked_by_id_users_id_fk" FOREIGN KEY ("revoked_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_appointment_id_appointments_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_lab_result_id_lab_results_id_fk" FOREIGN KEY ("lab_result_id") REFERENCES "public"."lab_results"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_uploaded_by_id_users_id_fk" FOREIGN KEY ("uploaded_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_last_modified_by_id_users_id_fk" FOREIGN KEY ("last_modified_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imaging" ADD CONSTRAINT "imaging_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imaging" ADD CONSTRAINT "imaging_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imaging" ADD CONSTRAINT "imaging_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imaging" ADD CONSTRAINT "imaging_ordered_by_id_users_id_fk" FOREIGN KEY ("ordered_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imaging" ADD CONSTRAINT "imaging_reported_by_id_users_id_fk" FOREIGN KEY ("reported_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_result_attachments" ADD CONSTRAINT "lab_result_attachments_uploaded_by_id_users_id_fk" FOREIGN KEY ("uploaded_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_result_attachments" ADD CONSTRAINT "lab_result_attachments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_result_attachments" ADD CONSTRAINT "lab_result_attachments_lab_result_id_lab_results_id_fk" FOREIGN KEY ("lab_result_id") REFERENCES "public"."lab_results"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_ordered_by_id_users_id_fk" FOREIGN KEY ("ordered_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_received_by_id_users_id_fk" FOREIGN KEY ("received_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_performed_by_id_users_id_fk" FOREIGN KEY ("performed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_results" ADD CONSTRAINT "lab_results_reviewed_by_id_users_id_fk" FOREIGN KEY ("reviewed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prescription_dispenses" ADD CONSTRAINT "prescription_dispenses_prescription_id_prescriptions_id_fk" FOREIGN KEY ("prescription_id") REFERENCES "public"."prescriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prescription_medications" ADD CONSTRAINT "prescription_medications_prescription_id_prescriptions_id_fk" FOREIGN KEY ("prescription_id") REFERENCES "public"."prescriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prescription_medications" ADD CONSTRAINT "prescription_medications_medicine_id_medicines_id_fk" FOREIGN KEY ("medicine_id") REFERENCES "public"."medicines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_prescribed_by_id_users_id_fk" FOREIGN KEY ("prescribed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_content_author_id_users_id_fk" FOREIGN KEY ("content_author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "procedures" ADD CONSTRAINT "procedures_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "procedures" ADD CONSTRAINT "procedures_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "procedures" ADD CONSTRAINT "procedures_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "procedures" ADD CONSTRAINT "procedures_performed_by_id_users_id_fk" FOREIGN KEY ("performed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_appointment_id_appointments_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_doctor_id_doctors_id_fk" FOREIGN KEY ("doctor_id") REFERENCES "public"."doctors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_referring_doctor_id_doctors_id_fk" FOREIGN KEY ("referring_doctor_id") REFERENCES "public"."doctors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_referring_patient_id_patients_id_fk" FOREIGN KEY ("referring_patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_receiving_doctor_id_doctors_id_fk" FOREIGN KEY ("receiving_doctor_id") REFERENCES "public"."doctors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_appointment_id_appointments_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_feedback_submitted_by_id_users_id_fk" FOREIGN KEY ("feedback_submitted_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_attachments" ADD CONSTRAINT "visit_attachments_uploaded_by_id_users_id_fk" FOREIGN KEY ("uploaded_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_attachments" ADD CONSTRAINT "visit_attachments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_attachments" ADD CONSTRAINT "visit_attachments_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_diagnoses" ADD CONSTRAINT "visit_diagnoses_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_imaging" ADD CONSTRAINT "visit_imaging_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_imaging" ADD CONSTRAINT "visit_imaging_imaging_id_imaging_id_fk" FOREIGN KEY ("imaging_id") REFERENCES "public"."imaging"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_lab_results" ADD CONSTRAINT "visit_lab_results_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_lab_results" ADD CONSTRAINT "visit_lab_results_lab_result_id_lab_results_id_fk" FOREIGN KEY ("lab_result_id") REFERENCES "public"."lab_results"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_prescriptions" ADD CONSTRAINT "visit_prescriptions_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_prescriptions" ADD CONSTRAINT "visit_prescriptions_prescription_id_prescriptions_id_fk" FOREIGN KEY ("prescription_id") REFERENCES "public"."prescriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_procedures" ADD CONSTRAINT "visit_procedures_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_procedures" ADD CONSTRAINT "visit_procedures_procedure_id_procedures_id_fk" FOREIGN KEY ("procedure_id") REFERENCES "public"."procedures"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visit_treatment_medications" ADD CONSTRAINT "visit_treatment_medications_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_provider_id_users_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_content_author_id_users_id_fk" FOREIGN KEY ("content_author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_follow_up_appointment_id_appointments_id_fk" FOREIGN KEY ("follow_up_appointment_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinic_sponsorship_payments" ADD CONSTRAINT "clinic_sponsorship_payments_sponsorship_id_clinic_sponsorships_id_fk" FOREIGN KEY ("sponsorship_id") REFERENCES "public"."clinic_sponsorships"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinic_sponsorships" ADD CONSTRAINT "clinic_sponsorships_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinic_sponsorships" ADD CONSTRAINT "clinic_sponsorships_rep_id_medical_representatives_id_fk" FOREIGN KEY ("rep_id") REFERENCES "public"."medical_representatives"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinic_sponsorships" ADD CONSTRAINT "clinic_sponsorships_rep_user_id_users_id_fk" FOREIGN KEY ("rep_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinic_sponsorships" ADD CONSTRAINT "clinic_sponsorships_initiated_by_user_id_users_id_fk" FOREIGN KEY ("initiated_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinic_sponsorships" ADD CONSTRAINT "clinic_sponsorships_responded_by_id_users_id_fk" FOREIGN KEY ("responded_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hmo_claim_batch_claims" ADD CONSTRAINT "hmo_claim_batch_claims_batch_id_hmo_claim_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."hmo_claim_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hmo_claim_batch_claims" ADD CONSTRAINT "hmo_claim_batch_claims_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hmo_claim_batch_remittances" ADD CONSTRAINT "hmo_claim_batch_remittances_batch_id_hmo_claim_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."hmo_claim_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hmo_claim_batch_remittances" ADD CONSTRAINT "hmo_claim_batch_remittances_recorded_by_id_users_id_fk" FOREIGN KEY ("recorded_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hmo_claim_batches" ADD CONSTRAINT "hmo_claim_batches_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hmo_claim_batches" ADD CONSTRAINT "hmo_claim_batches_hmo_id_hmos_id_fk" FOREIGN KEY ("hmo_id") REFERENCES "public"."hmos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hmo_claim_batches" ADD CONSTRAINT "hmo_claim_batches_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hmos" ADD CONSTRAINT "hmos_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_discounts" ADD CONSTRAINT "invoice_discounts_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_discounts" ADD CONSTRAINT "invoice_discounts_applied_by_id_users_id_fk" FOREIGN KEY ("applied_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_pay_links" ADD CONSTRAINT "invoice_pay_links_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_pay_links" ADD CONSTRAINT "invoice_pay_links_account_id_payment_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."payment_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payment_claims" ADD CONSTRAINT "invoice_payment_claims_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payment_claims" ADD CONSTRAINT "invoice_payment_claims_account_id_payment_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."payment_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payment_claims" ADD CONSTRAINT "invoice_payment_claims_decided_by_id_users_id_fk" FOREIGN KEY ("decided_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_processed_by_id_users_id_fk" FOREIGN KEY ("processed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_account_id_payment_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."payment_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_professional_fee_doctor_id_doctors_id_fk" FOREIGN KEY ("professional_fee_doctor_id") REFERENCES "public"."doctors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_philhealth_case_rate_id_philhealth_case_rates_id_fk" FOREIGN KEY ("philhealth_case_rate_id") REFERENCES "public"."philhealth_case_rates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_bir_issued_by_id_users_id_fk" FOREIGN KEY ("bir_issued_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_insurance_hmo_id_hmos_id_fk" FOREIGN KEY ("insurance_hmo_id") REFERENCES "public"."hmos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_insurance_batch_id_hmo_claim_batches_id_fk" FOREIGN KEY ("insurance_batch_id") REFERENCES "public"."hmo_claim_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_accounts" ADD CONSTRAINT "payment_accounts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_accounts" ADD CONSTRAINT "payment_accounts_doctor_id_doctors_id_fk" FOREIGN KEY ("doctor_id") REFERENCES "public"."doctors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_accounts" ADD CONSTRAINT "payment_accounts_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "philhealth_case_rates" ADD CONSTRAINT "philhealth_case_rates_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD CONSTRAINT "platform_invoices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_orders" ADD CONSTRAINT "subscription_orders_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_orders" ADD CONSTRAINT "subscription_orders_sponsorship_id_clinic_sponsorships_id_fk" FOREIGN KEY ("sponsorship_id") REFERENCES "public"."clinic_sponsorships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_items" ADD CONSTRAINT "inventory_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_items" ADD CONSTRAINT "inventory_items_medicine_id_medicines_id_fk" FOREIGN KEY ("medicine_id") REFERENCES "public"."medicines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_items" ADD CONSTRAINT "inventory_items_last_restocked_by_id_users_id_fk" FOREIGN KEY ("last_restocked_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_item_id_inventory_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."inventory_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_prescription_id_prescriptions_id_fk" FOREIGN KEY ("prescription_id") REFERENCES "public"."prescriptions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_performed_by_id_users_id_fk" FOREIGN KEY ("performed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medicines" ADD CONSTRAINT "medicines_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_medical_representative_id_medical_representatives_id_fk" FOREIGN KEY ("medical_representative_id") REFERENCES "public"."medical_representatives"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_payments" ADD CONSTRAINT "medical_representative_payments_rep_id_medical_representatives_id_fk" FOREIGN KEY ("rep_id") REFERENCES "public"."medical_representatives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_visit_products" ADD CONSTRAINT "medical_representative_visit_products_visit_id_medical_representative_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."medical_representative_visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_visit_products" ADD CONSTRAINT "medical_representative_visit_products_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_visits" ADD CONSTRAINT "medical_representative_visits_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_visits" ADD CONSTRAINT "medical_representative_visits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_visits" ADD CONSTRAINT "medical_representative_visits_medical_representative_id_medical_representatives_id_fk" FOREIGN KEY ("medical_representative_id") REFERENCES "public"."medical_representatives"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_visits" ADD CONSTRAINT "medical_representative_visits_clinic_id_tenants_id_fk" FOREIGN KEY ("clinic_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_visits" ADD CONSTRAINT "medical_representative_visits_linked_clinic_id_tenants_id_fk" FOREIGN KEY ("linked_clinic_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_visits" ADD CONSTRAINT "medical_representative_visits_responded_by_users_id_fk" FOREIGN KEY ("responded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representative_visits" ADD CONSTRAINT "medical_representative_visits_checked_in_by_users_id_fk" FOREIGN KEY ("checked_in_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representatives" ADD CONSTRAINT "medical_representatives_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representatives" ADD CONSTRAINT "medical_representatives_team_id_rep_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."rep_teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representatives" ADD CONSTRAINT "medical_representatives_team_invite_team_id_rep_teams_id_fk" FOREIGN KEY ("team_invite_team_id") REFERENCES "public"."rep_teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "medical_representatives" ADD CONSTRAINT "medical_representatives_team_invite_invited_by_users_id_fk" FOREIGN KEY ("team_invite_invited_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_access_requests" ADD CONSTRAINT "rep_access_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_access_requests" ADD CONSTRAINT "rep_access_requests_medical_representative_id_medical_representatives_id_fk" FOREIGN KEY ("medical_representative_id") REFERENCES "public"."medical_representatives"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_access_requests" ADD CONSTRAINT "rep_access_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_access_requests" ADD CONSTRAINT "rep_access_requests_responded_by_users_id_fk" FOREIGN KEY ("responded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_ai_usages" ADD CONSTRAINT "rep_ai_usages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_deliveries" ADD CONSTRAINT "rep_deliveries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_deliveries" ADD CONSTRAINT "rep_deliveries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_deliveries" ADD CONSTRAINT "rep_deliveries_medical_representative_id_medical_representatives_id_fk" FOREIGN KEY ("medical_representative_id") REFERENCES "public"."medical_representatives"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_deliveries" ADD CONSTRAINT "rep_deliveries_clinic_id_tenants_id_fk" FOREIGN KEY ("clinic_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_deliveries" ADD CONSTRAINT "rep_deliveries_visit_id_medical_representative_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."medical_representative_visits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_deliveries" ADD CONSTRAINT "rep_deliveries_responded_by_users_id_fk" FOREIGN KEY ("responded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_delivery_lines" ADD CONSTRAINT "rep_delivery_lines_delivery_id_rep_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."rep_deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_delivery_lines" ADD CONSTRAINT "rep_delivery_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_delivery_lines" ADD CONSTRAINT "rep_delivery_lines_inventory_item_id_inventory_items_id_fk" FOREIGN KEY ("inventory_item_id") REFERENCES "public"."inventory_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_referral_codes" ADD CONSTRAINT "rep_referral_codes_rep_id_medical_representatives_id_fk" FOREIGN KEY ("rep_id") REFERENCES "public"."medical_representatives"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_stock_links" ADD CONSTRAINT "rep_stock_links_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_stock_links" ADD CONSTRAINT "rep_stock_links_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_stock_links" ADD CONSTRAINT "rep_stock_links_inventory_item_id_inventory_items_id_fk" FOREIGN KEY ("inventory_item_id") REFERENCES "public"."inventory_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_stock_links" ADD CONSTRAINT "rep_stock_links_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_team_managers" ADD CONSTRAINT "rep_team_managers_team_id_rep_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."rep_teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_team_managers" ADD CONSTRAINT "rep_team_managers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_team_payments" ADD CONSTRAINT "rep_team_payments_team_id_rep_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."rep_teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_tenants" ADD CONSTRAINT "rep_tenants_rep_id_medical_representatives_id_fk" FOREIGN KEY ("rep_id") REFERENCES "public"."medical_representatives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rep_tenants" ADD CONSTRAINT "rep_tenants_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_last_message_sender_id_users_id_fk" FOREIGN KEY ("last_message_sender_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_hidden_for" ADD CONSTRAINT "message_hidden_for_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_hidden_for" ADD CONSTRAINT "message_hidden_for_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_broadcast_id_support_broadcasts_id_fk" FOREIGN KEY ("broadcast_id") REFERENCES "public"."support_broadcasts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_announcement_tenants" ADD CONSTRAINT "platform_announcement_tenants_platform_announcement_id_platform_announcements_id_fk" FOREIGN KEY ("platform_announcement_id") REFERENCES "public"."platform_announcements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_announcement_tenants" ADD CONSTRAINT "platform_announcement_tenants_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sms_messages" ADD CONSTRAINT "sms_messages_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sms_messages" ADD CONSTRAINT "sms_messages_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sms_preferences" ADD CONSTRAINT "sms_preferences_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sms_usage" ADD CONSTRAINT "sms_usage_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_broadcast_tenants" ADD CONSTRAINT "support_broadcast_tenants_support_broadcast_id_support_broadcasts_id_fk" FOREIGN KEY ("support_broadcast_id") REFERENCES "public"."support_broadcasts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_broadcast_tenants" ADD CONSTRAINT "support_broadcast_tenants_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_request_replies" ADD CONSTRAINT "support_request_replies_support_request_id_support_requests_id_fk" FOREIGN KEY ("support_request_id") REFERENCES "public"."support_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_requests" ADD CONSTRAINT "support_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_requests" ADD CONSTRAINT "support_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log_archives" ADD CONSTRAINT "audit_log_archives_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_records" ADD CONSTRAINT "backup_records_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_records" ADD CONSTRAINT "backup_records_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_records" ADD CONSTRAINT "backup_records_restored_by_users_id_fk" FOREIGN KEY ("restored_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_endpoint_id_webhook_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."webhook_endpoints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "accountants_tenant_employee_id_idx" ON "accountants" USING btree ("tenant_id","employee_id");--> statement-breakpoint
CREATE INDEX "accountants_tenant_license_number_idx" ON "accountants" USING btree ("tenant_id","license_number");--> statement-breakpoint
CREATE INDEX "accountants_tenant_department_status_idx" ON "accountants" USING btree ("tenant_id","department","status");--> statement-breakpoint
CREATE INDEX "accountants_tenant_status_idx" ON "accountants" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "accountants_tenant_created_at_idx" ON "accountants" USING btree ("tenant_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "admins_tenant_status_idx" ON "admins" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "admins_tenant_department_status_idx" ON "admins" USING btree ("tenant_id","department","status");--> statement-breakpoint
CREATE INDEX "admins_tenant_access_level_status_idx" ON "admins" USING btree ("tenant_id","access_level","status");--> statement-breakpoint
CREATE INDEX "api_keys_tenant_idx" ON "api_keys" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "api_keys_key_id_uq" ON "api_keys" USING btree ("key_id");--> statement-breakpoint
CREATE INDEX "doctor_internal_notes_doctor_idx" ON "doctor_internal_notes" USING btree ("doctor_id","position");--> statement-breakpoint
CREATE INDEX "doctors_specialization_idx" ON "doctors" USING btree ("specialization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "doctors_tenant_license_number_uq" ON "doctors" USING btree ("tenant_id","license_number") WHERE "doctors"."license_number" is not null;--> statement-breakpoint
CREATE INDEX "doctors_tenant_ptr_idx" ON "doctors" USING btree ("tenant_id","ptr");--> statement-breakpoint
CREATE INDEX "doctors_tenant_specialization_status_idx" ON "doctors" USING btree ("tenant_id","specialization_id","status");--> statement-breakpoint
CREATE INDEX "doctors_tenant_department_status_idx" ON "doctors" USING btree ("tenant_id","department","status");--> statement-breakpoint
CREATE INDEX "doctors_tenant_status_idx" ON "doctors" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "medical_technologists_tenant_employee_id_idx" ON "medical_technologists" USING btree ("tenant_id","employee_id");--> statement-breakpoint
CREATE INDEX "medical_technologists_tenant_license_number_idx" ON "medical_technologists" USING btree ("tenant_id","license_number");--> statement-breakpoint
CREATE INDEX "medical_technologists_tenant_status_idx" ON "medical_technologists" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "medical_technologists_tenant_created_at_idx" ON "medical_technologists" USING btree ("tenant_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "membership_referrals_patient_idx" ON "membership_referrals" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "membership_transactions_membership_idx" ON "membership_transactions" USING btree ("membership_id","position");--> statement-breakpoint
CREATE INDEX "memberships_patient_idx" ON "memberships" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "memberships_tier_idx" ON "memberships" USING btree ("tier");--> statement-breakpoint
CREATE INDEX "memberships_status_idx" ON "memberships" USING btree ("status");--> statement-breakpoint
CREATE INDEX "memberships_referred_by_idx" ON "memberships" USING btree ("referred_by_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memberships_tenant_membership_number_uq" ON "memberships" USING btree ("tenant_id","membership_number") WHERE "memberships"."membership_number" is not null;--> statement-breakpoint
CREATE INDEX "memberships_tenant_tier_status_idx" ON "memberships" USING btree ("tenant_id","tier","status");--> statement-breakpoint
CREATE INDEX "memberships_tenant_points_idx" ON "memberships" USING btree ("tenant_id","points" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "memberships_tenant_expiry_date_idx" ON "memberships" USING btree ("tenant_id","expiry_date");--> statement-breakpoint
CREATE INDEX "nurses_tenant_employee_id_idx" ON "nurses" USING btree ("tenant_id","employee_id");--> statement-breakpoint
CREATE INDEX "nurses_tenant_license_number_idx" ON "nurses" USING btree ("tenant_id","license_number");--> statement-breakpoint
CREATE INDEX "nurses_tenant_department_status_idx" ON "nurses" USING btree ("tenant_id","department","status");--> statement-breakpoint
CREATE INDEX "nurses_tenant_specialization_status_idx" ON "nurses" USING btree ("tenant_id","specialization","status");--> statement-breakpoint
CREATE INDEX "nurses_tenant_status_idx" ON "nurses" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "nurses_tenant_created_at_idx" ON "nurses" USING btree ("tenant_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "permissions_user_idx" ON "permissions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "permissions_role_idx" ON "permissions" USING btree ("role_id");--> statement-breakpoint
CREATE INDEX "permissions_tenant_user_resource_idx" ON "permissions" USING btree ("tenant_id","user_id","resource");--> statement-breakpoint
CREATE INDEX "permissions_tenant_role_resource_idx" ON "permissions" USING btree ("tenant_id","role_id","resource");--> statement-breakpoint
CREATE INDEX "permissions_tenant_resource_idx" ON "permissions" USING btree ("tenant_id","resource");--> statement-breakpoint
CREATE INDEX "receptionists_tenant_employee_id_idx" ON "receptionists" USING btree ("tenant_id","employee_id");--> statement-breakpoint
CREATE INDEX "receptionists_tenant_department_status_idx" ON "receptionists" USING btree ("tenant_id","department","status");--> statement-breakpoint
CREATE INDEX "receptionists_tenant_status_idx" ON "receptionists" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "receptionists_tenant_created_at_idx" ON "receptionists" USING btree ("tenant_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "role_permissions_permission_idx" ON "role_permissions" USING btree ("permission_id");--> statement-breakpoint
CREATE INDEX "roles_level_idx" ON "roles" USING btree ("level");--> statement-breakpoint
CREATE INDEX "roles_tenant_name_active_idx" ON "roles" USING btree ("tenant_id","name","is_active");--> statement-breakpoint
CREATE INDEX "roles_tenant_level_idx" ON "roles" USING btree ("tenant_id","level" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "roles_tenant_active_idx" ON "roles" USING btree ("tenant_id","is_active");--> statement-breakpoint
CREATE INDEX "rooms_room_type_idx" ON "rooms" USING btree ("room_type");--> statement-breakpoint
CREATE INDEX "rooms_tenant_room_type_status_idx" ON "rooms" USING btree ("tenant_id","room_type","status");--> statement-breakpoint
CREATE INDEX "rooms_tenant_status_idx" ON "rooms" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "settings_display_ad_files_settings_idx" ON "settings_display_ad_files" USING btree ("settings_id");--> statement-breakpoint
CREATE UNIQUE INDEX "specializations_name_uq" ON "specializations" USING btree ("name");--> statement-breakpoint
CREATE INDEX "specializations_active_idx" ON "specializations" USING btree ("active");--> statement-breakpoint
CREATE INDEX "specializations_category_active_idx" ON "specializations" USING btree ("category","active");--> statement-breakpoint
CREATE INDEX "staff_tenant_employee_id_idx" ON "staff" USING btree ("tenant_id","employee_id");--> statement-breakpoint
CREATE INDEX "staff_tenant_department_idx" ON "staff" USING btree ("tenant_id","department");--> statement-breakpoint
CREATE INDEX "staff_tenant_position_idx" ON "staff" USING btree ("tenant_id","position");--> statement-breakpoint
CREATE INDEX "staff_tenant_status_idx" ON "staff" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "tenant_payments_tenant_idx" ON "tenant_payments" USING btree ("tenant_id","position");--> statement-breakpoint
CREATE INDEX "tenant_payments_order_id_idx" ON "tenant_payments" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "tenant_payments_transaction_id_idx" ON "tenant_payments" USING btree ("transaction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_subdomain_uq" ON "tenants" USING btree ("subdomain");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_location_code_uq" ON "tenants" USING btree ("location_code") WHERE "tenants"."location_code" is not null;--> statement-breakpoint
CREATE INDEX "tenants_status_idx" ON "tenants" USING btree ("status");--> statement-breakpoint
CREATE INDEX "tenants_subscription_status_idx" ON "tenants" USING btree ("subscription_status");--> statement-breakpoint
CREATE INDEX "tenants_subscription_last_order_id_idx" ON "tenants" USING btree ("subscription_last_order_id");--> statement-breakpoint
CREATE INDEX "tenants_subscription_paypal_order_id_idx" ON "tenants" USING btree ("subscription_paypal_order_id");--> statement-breakpoint
CREATE INDEX "tenants_created_at_idx" ON "tenants" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "tenants_referral_rep_id_idx" ON "tenants" USING btree ("referral_rep_id","created_at" DESC NULLS LAST) WHERE "tenants"."referral_rep_id" is not null;--> statement-breakpoint
CREATE INDEX "user_permissions_permission_idx" ON "user_permissions" USING btree ("permission_id");--> statement-breakpoint
CREATE INDEX "users_email_tenant_idx" ON "users" USING btree ("email","tenant_id");--> statement-breakpoint
CREATE INDEX "users_tenant_status_idx" ON "users" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "users_role_status_idx" ON "users" USING btree ("role_id","status");--> statement-breakpoint
CREATE INDEX "users_status_idx" ON "users" USING btree ("status");--> statement-breakpoint
CREATE INDEX "users_staff_info_idx" ON "users" USING btree ("staff_info_id");--> statement-breakpoint
CREATE INDEX "users_admin_profile_idx" ON "users" USING btree ("admin_profile_id");--> statement-breakpoint
CREATE INDEX "users_doctor_profile_idx" ON "users" USING btree ("doctor_profile_id");--> statement-breakpoint
CREATE INDEX "users_nurse_profile_idx" ON "users" USING btree ("nurse_profile_id");--> statement-breakpoint
CREATE INDEX "users_receptionist_profile_idx" ON "users" USING btree ("receptionist_profile_id");--> statement-breakpoint
CREATE INDEX "users_accountant_profile_idx" ON "users" USING btree ("accountant_profile_id");--> statement-breakpoint
CREATE INDEX "users_medical_representative_profile_idx" ON "users" USING btree ("medical_representative_profile_id");--> statement-breakpoint
CREATE INDEX "users_medical_technologist_profile_idx" ON "users" USING btree ("medical_technologist_profile_id");--> statement-breakpoint
CREATE INDEX "users_last_login_idx" ON "users" USING btree ("last_login" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "users_created_at_idx" ON "users" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "users_invite_token_hash_idx" ON "users" USING btree ("invite_token_hash") WHERE "users"."invite_token_hash" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "activation_codes_code_hash_uq" ON "activation_codes" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "activation_codes_tenant_idx" ON "activation_codes" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "activation_codes_batch_status_idx" ON "activation_codes" USING btree ("batch_id","status");--> statement-breakpoint
CREATE INDEX "emcr_access_requests_tenant_status_created_at_idx" ON "emcr_access_requests" USING btree ("tenant_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "emcr_access_requests_account_status_idx" ON "emcr_access_requests" USING btree ("account_id","status");--> statement-breakpoint
CREATE INDEX "emcr_access_requests_patient_idx" ON "emcr_access_requests" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "emcr_account_dependents_account_idx" ON "emcr_account_dependents" USING btree ("account_id","position");--> statement-breakpoint
CREATE INDEX "emcr_account_dependents_patient_idx" ON "emcr_account_dependents" USING btree ("patient_id");--> statement-breakpoint
CREATE UNIQUE INDEX "emcr_accounts_phone_uq" ON "emcr_accounts" USING btree ("phone") WHERE "emcr_accounts"."phone" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "emcr_accounts_self_patient_uq" ON "emcr_accounts" USING btree ("self_patient_id") WHERE "emcr_accounts"."self_patient_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "emcr_accounts_login_id_uq" ON "emcr_accounts" USING btree ("login_id") WHERE "emcr_accounts"."login_id" is not null;--> statement-breakpoint
CREATE INDEX "emcr_accounts_activation_expires_at_idx" ON "emcr_accounts" USING btree ("activation_expires_at");--> statement-breakpoint
CREATE INDEX "emcr_invite_dependents_patient_idx" ON "emcr_invite_dependents" USING btree ("patient_id");--> statement-breakpoint
CREATE UNIQUE INDEX "emcr_invites_code_hash_uq" ON "emcr_invites" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "emcr_invites_tenant_patient_used_revoked_idx" ON "emcr_invites" USING btree ("tenant_id","patient_id","used_at","revoked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "health_summary_share_links_token_hash_uq" ON "health_summary_share_links" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "health_summary_share_links_patient_expires_at_idx" ON "health_summary_share_links" USING btree ("patient_id","expires_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "health_summary_share_links_shared_by_idx" ON "health_summary_share_links" USING btree ("shared_by_id") WHERE "health_summary_share_links"."shared_by_id" is not null;--> statement-breakpoint
CREATE INDEX "health_summary_share_links_account_idx" ON "health_summary_share_links" USING btree ("account_id") WHERE "health_summary_share_links"."account_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "mobile_devices_user_device_uq" ON "mobile_devices" USING btree ("user_id","device_id") WHERE "mobile_devices"."user_id" is not null;--> statement-breakpoint
CREATE INDEX "mobile_devices_push_token_idx" ON "mobile_devices" USING btree ("push_token") WHERE "mobile_devices"."push_token" is not null;--> statement-breakpoint
CREATE INDEX "mobile_devices_device_id_idx" ON "mobile_devices" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "mobile_devices_tenant_idx" ON "mobile_devices" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "patient_attachments_patient_idx" ON "patient_attachments" USING btree ("patient_id","position");--> statement-breakpoint
CREATE INDEX "patient_attachments_tenant_idx" ON "patient_attachments" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "patient_guardians_patient_idx" ON "patient_guardians" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "patient_guardians_guardian_patient_idx" ON "patient_guardians" USING btree ("guardian_patient_id");--> statement-breakpoint
CREATE INDEX "patient_messages_patient_tenant_created_at_idx" ON "patient_messages" USING btree ("patient_id","tenant_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "patient_messages_tenant_created_at_idx" ON "patient_messages" USING btree ("tenant_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "patient_notes_patient_created_at_idx" ON "patient_notes" USING btree ("patient_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "patient_notes_patient_visibility_idx" ON "patient_notes" USING btree ("patient_id","visibility");--> statement-breakpoint
CREATE INDEX "patient_notes_author_user_created_at_idx" ON "patient_notes" USING btree ("author_user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "patient_notes_tenant_patient_visibility_created_at_idx" ON "patient_notes" USING btree ("tenant_id","patient_id","visibility","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "patient_pre_existing_conditions_patient_idx" ON "patient_pre_existing_conditions" USING btree ("patient_id","position");--> statement-breakpoint
CREATE INDEX "patient_tenants_tenant_idx" ON "patient_tenants" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "patients_patient_code_uq" ON "patients" USING btree ("patient_code") WHERE "patients"."patient_code" is not null;--> statement-breakpoint
CREATE INDEX "patients_last_name_first_name_idx" ON "patients" USING btree ("last_name","first_name");--> statement-breakpoint
CREATE INDEX "patients_email_idx" ON "patients" USING btree ("email") WHERE "patients"."email" is not null;--> statement-breakpoint
CREATE INDEX "patients_date_of_birth_idx" ON "patients" USING btree ("date_of_birth");--> statement-breakpoint
CREATE INDEX "patients_created_at_idx" ON "patients" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "patients_identifiers_phil_health_idx" ON "patients" USING btree ("identifiers_phil_health") WHERE "patients"."identifiers_phil_health" is not null;--> statement-breakpoint
CREATE INDEX "patients_identifiers_gov_id_idx" ON "patients" USING btree ("identifiers_gov_id") WHERE "patients"."identifiers_gov_id" is not null;--> statement-breakpoint
CREATE INDEX "patients_phone_idx" ON "patients" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "patients_contacts_phone_idx" ON "patients" USING btree ("contacts_phone") WHERE "patients"."contacts_phone" is not null;--> statement-breakpoint
CREATE INDEX "patients_account_id_idx" ON "patients" USING btree ("account_id") WHERE "patients"."account_id" is not null;--> statement-breakpoint
CREATE INDEX "patients_login_qr_token_hash_idx" ON "patients" USING btree ("login_qr_token_hash") WHERE "patients"."login_qr_token_hash" is not null;--> statement-breakpoint
CREATE INDEX "patients_tags_idx" ON "patients" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "patients_segment_is_vip_idx" ON "patients" USING btree ("id") WHERE "patients"."segment_is_vip";--> statement-breakpoint
CREATE INDEX "patients_segment_is_high_risk_idx" ON "patients" USING btree ("id") WHERE "patients"."segment_is_high_risk";--> statement-breakpoint
CREATE INDEX "patients_segment_is_high_utilizer_idx" ON "patients" USING btree ("id") WHERE "patients"."segment_is_high_utilizer";--> statement-breakpoint
CREATE INDEX "patients_segment_has_outstanding_balance_idx" ON "patients" USING btree ("id") WHERE "patients"."segment_has_outstanding_balance";--> statement-breakpoint
CREATE UNIQUE INDEX "surveys_visit_uq" ON "surveys" USING btree ("visit_id");--> statement-breakpoint
CREATE INDEX "surveys_patient_idx" ON "surveys" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "surveys_tenant_submitted_at_idx" ON "surveys" USING btree ("tenant_id","submitted_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "voucher_batches_batch_number_uq" ON "voucher_batches" USING btree ("batch_number");--> statement-breakpoint
CREATE INDEX "voucher_batches_tenant_idx" ON "voucher_batches" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "voucher_batches_status_idx" ON "voucher_batches" USING btree ("status");--> statement-breakpoint
CREATE INDEX "waitlist_entries_status_idx" ON "waitlist_entries" USING btree ("status");--> statement-breakpoint
CREATE INDEX "waitlist_entries_tenant_status_priority_created_at_idx" ON "waitlist_entries" USING btree ("tenant_id","status","priority" DESC NULLS LAST,"created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "waitlist_entries_waiting_patient_uq" ON "waitlist_entries" USING btree ("tenant_id","patient_id") WHERE "waitlist_entries"."status" = 'waiting';--> statement-breakpoint
CREATE INDEX "waitlist_entries_patient_idx" ON "waitlist_entries" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "appointments_patient_idx" ON "appointments" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "appointments_scheduled_at_idx" ON "appointments" USING btree ("scheduled_at");--> statement-breakpoint
CREATE INDEX "appointments_queue_number_idx" ON "appointments" USING btree ("queue_number");--> statement-breakpoint
CREATE INDEX "appointments_room_idx" ON "appointments" USING btree ("room");--> statement-breakpoint
CREATE INDEX "appointments_tenant_recurring_parent_idx" ON "appointments" USING btree ("tenant_id","recurring_parent_id") WHERE "appointments"."recurring_parent_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "appointments_tenant_appointment_code_uq" ON "appointments" USING btree ("tenant_id","appointment_code") WHERE "appointments"."appointment_code" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "appointments_active_doctor_slot_uq" ON "appointments" USING btree ("tenant_id","doctor_id","appointment_date","appointment_time") WHERE "appointments"."status" in ('pending', 'scheduled', 'confirmed', 'rescheduled') and "appointments"."doctor_id" is not null and "appointments"."appointment_date" is not null and "appointments"."appointment_time" is not null and "appointments"."is_walk_in" = false;--> statement-breakpoint
CREATE INDEX "appointments_tenant_date_time_idx" ON "appointments" USING btree ("tenant_id","appointment_date","appointment_time");--> statement-breakpoint
CREATE INDEX "appointments_tenant_doctor_date_idx" ON "appointments" USING btree ("tenant_id","doctor_id","appointment_date");--> statement-breakpoint
CREATE INDEX "appointments_tenant_provider_scheduled_idx" ON "appointments" USING btree ("tenant_id","provider_id","scheduled_at");--> statement-breakpoint
CREATE INDEX "appointments_tenant_patient_date_idx" ON "appointments" USING btree ("tenant_id","patient_id","appointment_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "appointments_tenant_patient_status_idx" ON "appointments" USING btree ("tenant_id","patient_id","status");--> statement-breakpoint
CREATE INDEX "appointments_tenant_status_scheduled_idx" ON "appointments" USING btree ("tenant_id","status","scheduled_at");--> statement-breakpoint
CREATE INDEX "appointments_tenant_room_date_time_idx" ON "appointments" USING btree ("tenant_id","room","appointment_date","appointment_time");--> statement-breakpoint
CREATE INDEX "appointments_tenant_walk_in_date_idx" ON "appointments" USING btree ("tenant_id","is_walk_in","appointment_date");--> statement-breakpoint
CREATE INDEX "appointments_tenant_date_status_idx" ON "appointments" USING btree ("tenant_id","appointment_date","status");--> statement-breakpoint
CREATE INDEX "appointments_tenant_patient_created_idx" ON "appointments" USING btree ("tenant_id","patient_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "appointments_tenant_created_by_idx" ON "appointments" USING btree ("tenant_id","created_by_id");--> statement-breakpoint
CREATE INDEX "appointments_date_status_idx" ON "appointments" USING btree ("appointment_date","status");--> statement-breakpoint
CREATE INDEX "appointments_tenant_archived_created_idx" ON "appointments" USING btree ("tenant_id","archived","created_at");--> statement-breakpoint
CREATE INDEX "appointments_queue_idx" ON "appointments" USING btree ("queue_id");--> statement-breakpoint
CREATE INDEX "appointments_waitlist_filled_by_idx" ON "appointments" USING btree ("waitlist_filled_by_id");--> statement-breakpoint
CREATE INDEX "clinical_templates_tenant_owner_kind_idx" ON "clinical_templates" USING btree ("tenant_id","owner_id","kind");--> statement-breakpoint
CREATE INDEX "clinical_templates_tenant_shared_kind_idx" ON "clinical_templates" USING btree ("tenant_id","shared","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "clinical_templates_tenant_owner_shortcut_uq" ON "clinical_templates" USING btree ("tenant_id","owner_id","shortcut") WHERE "clinical_templates"."kind" = 'phrase' and "clinical_templates"."shortcut" is not null;--> statement-breakpoint
CREATE INDEX "document_requests_tenant_status_created_idx" ON "document_requests" USING btree ("tenant_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "document_requests_patient_created_idx" ON "document_requests" USING btree ("patient_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "document_requests_pending_uq" ON "document_requests" USING btree ("tenant_id","patient_id","kind") WHERE "document_requests"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "document_requests_visit_idx" ON "document_requests" USING btree ("visit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_seals_serial_uq" ON "document_seals" USING btree ("serial");--> statement-breakpoint
CREATE INDEX "document_seals_tenant_type_document_issued_idx" ON "document_seals" USING btree ("tenant_id","document_type","document_id","issued_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "documents_document_code_idx" ON "documents" USING btree ("document_code");--> statement-breakpoint
CREATE INDEX "documents_title_idx" ON "documents" USING btree ("title");--> statement-breakpoint
CREATE INDEX "documents_category_idx" ON "documents" USING btree ("category");--> statement-breakpoint
CREATE INDEX "documents_document_type_idx" ON "documents" USING btree ("document_type");--> statement-breakpoint
CREATE INDEX "documents_patient_idx" ON "documents" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "documents_visit_idx" ON "documents" USING btree ("visit_id");--> statement-breakpoint
CREATE INDEX "documents_appointment_idx" ON "documents" USING btree ("appointment_id");--> statement-breakpoint
CREATE INDEX "documents_lab_result_idx" ON "documents" USING btree ("lab_result_id");--> statement-breakpoint
CREATE INDEX "documents_invoice_idx" ON "documents" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "documents_tenant_patient_category_status_idx" ON "documents" USING btree ("tenant_id","patient_id","category","status");--> statement-breakpoint
CREATE INDEX "documents_tenant_category_status_idx" ON "documents" USING btree ("tenant_id","category","status");--> statement-breakpoint
CREATE INDEX "documents_tags_idx" ON "documents" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "documents_tenant_upload_date_idx" ON "documents" USING btree ("tenant_id","upload_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "documents_tenant_expiry_date_idx" ON "documents" USING btree ("tenant_id","expiry_date");--> statement-breakpoint
CREATE INDEX "documents_tenant_uploaded_by_upload_date_idx" ON "documents" USING btree ("tenant_id","uploaded_by_id","upload_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "documents_tenant_last_modified_by_idx" ON "documents" USING btree ("tenant_id","last_modified_by_id");--> statement-breakpoint
CREATE INDEX "documents_tenant_visit_category_idx" ON "documents" USING btree ("tenant_id","visit_id","category");--> statement-breakpoint
CREATE INDEX "documents_tenant_appointment_category_idx" ON "documents" USING btree ("tenant_id","appointment_id","category");--> statement-breakpoint
CREATE UNIQUE INDEX "documents_tenant_document_code_uq" ON "documents" USING btree ("tenant_id","document_code") WHERE "documents"."document_code" is not null;--> statement-breakpoint
CREATE INDEX "imaging_tenant_patient_order_date_idx" ON "imaging" USING btree ("tenant_id","patient_id","order_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "imaging_tenant_visit_idx" ON "imaging" USING btree ("tenant_id","visit_id");--> statement-breakpoint
CREATE INDEX "imaging_tenant_reported_by_idx" ON "imaging" USING btree ("tenant_id","reported_by_id");--> statement-breakpoint
CREATE INDEX "imaging_tenant_ordered_by_order_date_idx" ON "imaging" USING btree ("tenant_id","ordered_by_id","order_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "imaging_tenant_status_order_date_idx" ON "imaging" USING btree ("tenant_id","status","order_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "imaging_tenant_patient_status_idx" ON "imaging" USING btree ("tenant_id","patient_id","status");--> statement-breakpoint
CREATE INDEX "imaging_tenant_modality_idx" ON "imaging" USING btree ("tenant_id","modality");--> statement-breakpoint
CREATE INDEX "lab_result_attachments_lab_result_idx" ON "lab_result_attachments" USING btree ("lab_result_id","position");--> statement-breakpoint
CREATE INDEX "lab_results_patient_idx" ON "lab_results" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "lab_results_tenant_patient_order_date_idx" ON "lab_results" USING btree ("tenant_id","patient_id","order_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "lab_results_tenant_visit_idx" ON "lab_results" USING btree ("tenant_id","visit_id");--> statement-breakpoint
CREATE INDEX "lab_results_tenant_reviewed_by_idx" ON "lab_results" USING btree ("tenant_id","reviewed_by_id");--> statement-breakpoint
CREATE INDEX "lab_results_tenant_ordered_by_order_date_idx" ON "lab_results" USING btree ("tenant_id","ordered_by_id","order_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "lab_results_tenant_status_order_date_idx" ON "lab_results" USING btree ("tenant_id","status","order_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "lab_results_tenant_patient_status_idx" ON "lab_results" USING btree ("tenant_id","patient_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "lab_results_tenant_request_code_uq" ON "lab_results" USING btree ("tenant_id","request_code") WHERE "lab_results"."request_code" is not null;--> statement-breakpoint
CREATE INDEX "lab_results_tenant_archived_created_idx" ON "lab_results" USING btree ("tenant_id","archived","created_at");--> statement-breakpoint
CREATE INDEX "lab_results_tenant_order_code_idx" ON "lab_results" USING btree ("tenant_id","order_code") WHERE "lab_results"."order_code" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "prescription_dispenses_prescription_position_uq" ON "prescription_dispenses" USING btree ("prescription_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "prescription_medications_prescription_position_uq" ON "prescription_medications" USING btree ("prescription_id","position");--> statement-breakpoint
CREATE INDEX "prescription_medications_medicine_idx" ON "prescription_medications" USING btree ("medicine_id");--> statement-breakpoint
CREATE INDEX "prescriptions_tenant_patient_issued_idx" ON "prescriptions" USING btree ("tenant_id","patient_id","issued_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "prescriptions_tenant_visit_idx" ON "prescriptions" USING btree ("tenant_id","visit_id");--> statement-breakpoint
CREATE INDEX "prescriptions_tenant_prescribed_by_issued_idx" ON "prescriptions" USING btree ("tenant_id","prescribed_by_id","issued_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "prescriptions_tenant_status_issued_idx" ON "prescriptions" USING btree ("tenant_id","status","issued_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "prescriptions_tenant_patient_status_idx" ON "prescriptions" USING btree ("tenant_id","patient_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "prescriptions_tenant_prescription_code_uq" ON "prescriptions" USING btree ("tenant_id","prescription_code") WHERE "prescriptions"."prescription_code" is not null;--> statement-breakpoint
CREATE INDEX "prescriptions_status_issued_idx" ON "prescriptions" USING btree ("status","issued_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "prescriptions_tenant_archived_created_idx" ON "prescriptions" USING btree ("tenant_id","archived","created_at");--> statement-breakpoint
CREATE INDEX "procedures_tenant_patient_date_idx" ON "procedures" USING btree ("tenant_id","patient_id","date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "procedures_tenant_visit_idx" ON "procedures" USING btree ("tenant_id","visit_id");--> statement-breakpoint
CREATE INDEX "procedures_tenant_performed_by_date_idx" ON "procedures" USING btree ("tenant_id","performed_by_id","date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "procedures_tenant_type_date_idx" ON "procedures" USING btree ("tenant_id","type","date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "queues_queue_type_idx" ON "queues" USING btree ("queue_type");--> statement-breakpoint
CREATE INDEX "queues_patient_idx" ON "queues" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "queues_appointment_idx" ON "queues" USING btree ("appointment_id");--> statement-breakpoint
CREATE INDEX "queues_visit_idx" ON "queues" USING btree ("visit_id");--> statement-breakpoint
CREATE INDEX "queues_doctor_idx" ON "queues" USING btree ("doctor_id");--> statement-breakpoint
CREATE INDEX "queues_room_idx" ON "queues" USING btree ("room_id");--> statement-breakpoint
CREATE INDEX "queues_priority_idx" ON "queues" USING btree ("priority");--> statement-breakpoint
CREATE INDEX "queues_queued_at_idx" ON "queues" USING btree ("queued_at");--> statement-breakpoint
CREATE INDEX "queues_checked_in_idx" ON "queues" USING btree ("checked_in");--> statement-breakpoint
CREATE INDEX "queues_tenant_status_priority_queued_idx" ON "queues" USING btree ("tenant_id","status","priority","queued_at");--> statement-breakpoint
CREATE INDEX "queues_tenant_doctor_status_priority_idx" ON "queues" USING btree ("tenant_id","doctor_id","status","priority");--> statement-breakpoint
CREATE INDEX "queues_tenant_room_status_idx" ON "queues" USING btree ("tenant_id","room_id","status");--> statement-breakpoint
CREATE INDEX "queues_tenant_checked_in_status_idx" ON "queues" USING btree ("tenant_id","checked_in","status");--> statement-breakpoint
CREATE INDEX "queues_tenant_qr_code_idx" ON "queues" USING btree ("tenant_id","qr_code");--> statement-breakpoint
CREATE UNIQUE INDEX "queues_tenant_queue_number_uq" ON "queues" USING btree ("tenant_id","queue_number") WHERE "queues"."queue_number" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "queues_tenant_doctor_in_consult_uq" ON "queues" USING btree ("tenant_id","doctor_id") WHERE "queues"."status" = 'in-progress' and "queues"."doctor_id" is not null;--> statement-breakpoint
CREATE INDEX "referrals_referral_code_idx" ON "referrals" USING btree ("referral_code");--> statement-breakpoint
CREATE INDEX "referrals_type_idx" ON "referrals" USING btree ("type");--> statement-breakpoint
CREATE INDEX "referrals_referring_doctor_idx" ON "referrals" USING btree ("referring_doctor_id");--> statement-breakpoint
CREATE INDEX "referrals_referring_patient_idx" ON "referrals" USING btree ("referring_patient_id");--> statement-breakpoint
CREATE INDEX "referrals_receiving_doctor_idx" ON "referrals" USING btree ("receiving_doctor_id");--> statement-breakpoint
CREATE INDEX "referrals_patient_idx" ON "referrals" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "referrals_urgency_idx" ON "referrals" USING btree ("urgency");--> statement-breakpoint
CREATE INDEX "referrals_status_idx" ON "referrals" USING btree ("status");--> statement-breakpoint
CREATE INDEX "referrals_visit_idx" ON "referrals" USING btree ("visit_id");--> statement-breakpoint
CREATE INDEX "referrals_appointment_idx" ON "referrals" USING btree ("appointment_id");--> statement-breakpoint
CREATE INDEX "referrals_tenant_referring_doctor_status_idx" ON "referrals" USING btree ("tenant_id","referring_doctor_id","status");--> statement-breakpoint
CREATE INDEX "referrals_tenant_receiving_doctor_status_idx" ON "referrals" USING btree ("tenant_id","receiving_doctor_id","status");--> statement-breakpoint
CREATE INDEX "referrals_tenant_patient_status_idx" ON "referrals" USING btree ("tenant_id","patient_id","status");--> statement-breakpoint
CREATE INDEX "referrals_tenant_status_referred_date_idx" ON "referrals" USING btree ("tenant_id","status","referred_date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "referrals_tenant_type_status_idx" ON "referrals" USING btree ("tenant_id","type","status");--> statement-breakpoint
CREATE INDEX "referrals_tenant_feedback_submitted_by_idx" ON "referrals" USING btree ("tenant_id","feedback_submitted_by_id");--> statement-breakpoint
CREATE UNIQUE INDEX "referrals_tenant_referral_code_uq" ON "referrals" USING btree ("tenant_id","referral_code") WHERE "referrals"."referral_code" is not null;--> statement-breakpoint
CREATE INDEX "visit_attachments_visit_idx" ON "visit_attachments" USING btree ("visit_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "visit_diagnoses_visit_position_uq" ON "visit_diagnoses" USING btree ("visit_id","position");--> statement-breakpoint
CREATE INDEX "visit_diagnoses_code_idx" ON "visit_diagnoses" USING btree ("code");--> statement-breakpoint
CREATE INDEX "visit_imaging_imaging_idx" ON "visit_imaging" USING btree ("imaging_id");--> statement-breakpoint
CREATE INDEX "visit_lab_results_lab_result_idx" ON "visit_lab_results" USING btree ("lab_result_id");--> statement-breakpoint
CREATE INDEX "visit_prescriptions_prescription_idx" ON "visit_prescriptions" USING btree ("prescription_id");--> statement-breakpoint
CREATE INDEX "visit_procedures_procedure_idx" ON "visit_procedures" USING btree ("procedure_id");--> statement-breakpoint
CREATE UNIQUE INDEX "visit_treatment_medications_visit_position_uq" ON "visit_treatment_medications" USING btree ("visit_id","position");--> statement-breakpoint
CREATE INDEX "visits_patient_idx" ON "visits" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "visits_date_idx" ON "visits" USING btree ("date");--> statement-breakpoint
CREATE INDEX "visits_feedback_token_idx" ON "visits" USING btree ("feedback_token") WHERE "visits"."feedback_token" is not null;--> statement-breakpoint
CREATE INDEX "visits_tenant_patient_date_idx" ON "visits" USING btree ("tenant_id","patient_id","date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "visits_tenant_provider_date_idx" ON "visits" USING btree ("tenant_id","provider_id","date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "visits_tenant_status_date_idx" ON "visits" USING btree ("tenant_id","status","date" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "visits_tenant_visit_code_uq" ON "visits" USING btree ("tenant_id","visit_code") WHERE "visits"."visit_code" is not null;--> statement-breakpoint
CREATE INDEX "visits_treatment_plan_follow_up_date_idx" ON "visits" USING btree ("treatment_plan_follow_up_date") WHERE "visits"."treatment_plan_follow_up_date" is not null;--> statement-breakpoint
CREATE INDEX "visits_follow_up_date_idx" ON "visits" USING btree ("follow_up_date") WHERE "visits"."follow_up_date" is not null;--> statement-breakpoint
CREATE INDEX "visits_tenant_archived_created_idx" ON "visits" USING btree ("tenant_id","archived","created_at");--> statement-breakpoint
CREATE INDEX "visits_tenant_visit_type_date_idx" ON "visits" USING btree ("tenant_id","visit_type","date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "visits_tenant_date_status_idx" ON "visits" USING btree ("tenant_id","date","status");--> statement-breakpoint
CREATE INDEX "visits_tenant_patient_status_idx" ON "visits" USING btree ("tenant_id","patient_id","status");--> statement-breakpoint
CREATE INDEX "visits_follow_up_appointment_idx" ON "visits" USING btree ("follow_up_appointment_id");--> statement-breakpoint
CREATE INDEX "clinic_sponsorship_payments_sponsorship_idx" ON "clinic_sponsorship_payments" USING btree ("sponsorship_id","position");--> statement-breakpoint
CREATE INDEX "clinic_sponsorship_payments_order_id_idx" ON "clinic_sponsorship_payments" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "clinic_sponsorships_tenant_status_created_idx" ON "clinic_sponsorships" USING btree ("tenant_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "clinic_sponsorships_rep_user_status_created_idx" ON "clinic_sponsorships" USING btree ("rep_user_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "clinic_sponsorships_one_open_per_clinic_uq" ON "clinic_sponsorships" USING btree ("tenant_id") WHERE "clinic_sponsorships"."status" in ('pending', 'accepted');--> statement-breakpoint
CREATE INDEX "clinic_sponsorships_status_paid_through_idx" ON "clinic_sponsorships" USING btree ("status","paid_through");--> statement-breakpoint
CREATE INDEX "clinic_sponsorships_rep_idx" ON "clinic_sponsorships" USING btree ("rep_id");--> statement-breakpoint
CREATE INDEX "hmo_claim_batch_claims_batch_idx" ON "hmo_claim_batch_claims" USING btree ("batch_id","position");--> statement-breakpoint
CREATE INDEX "hmo_claim_batch_claims_invoice_idx" ON "hmo_claim_batch_claims" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "hmo_claim_batch_remittances_batch_idx" ON "hmo_claim_batch_remittances" USING btree ("batch_id","position");--> statement-breakpoint
CREATE INDEX "hmo_claim_batch_remittances_date_idx" ON "hmo_claim_batch_remittances" USING btree ("date");--> statement-breakpoint
CREATE UNIQUE INDEX "hmo_claim_batches_tenant_batch_number_uq" ON "hmo_claim_batches" USING btree ("tenant_id","batch_number");--> statement-breakpoint
CREATE INDEX "hmo_claim_batches_tenant_status_created_idx" ON "hmo_claim_batches" USING btree ("tenant_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "hmo_claim_batches_tenant_hmo_created_idx" ON "hmo_claim_batches" USING btree ("tenant_id","hmo_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "hmos_tenant_name_uq" ON "hmos" USING btree ("tenant_id",lower("name"));--> statement-breakpoint
CREATE INDEX "hmos_tenant_active_idx" ON "hmos" USING btree ("tenant_id","active");--> statement-breakpoint
CREATE INDEX "invoice_discounts_invoice_idx" ON "invoice_discounts" USING btree ("invoice_id","position");--> statement-breakpoint
CREATE INDEX "invoice_items_invoice_idx" ON "invoice_items" USING btree ("invoice_id","position");--> statement-breakpoint
CREATE INDEX "invoice_items_service_idx" ON "invoice_items" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX "invoice_pay_links_invoice_idx" ON "invoice_pay_links" USING btree ("invoice_id","created_at");--> statement-breakpoint
CREATE INDEX "invoice_pay_links_checkout_account_idx" ON "invoice_pay_links" USING btree ("checkout_id","account_id");--> statement-breakpoint
CREATE INDEX "invoice_payment_claims_invoice_status_idx" ON "invoice_payment_claims" USING btree ("invoice_id","status");--> statement-breakpoint
CREATE INDEX "invoice_payments_invoice_idx" ON "invoice_payments" USING btree ("invoice_id","position");--> statement-breakpoint
CREATE INDEX "invoice_payments_date_idx" ON "invoice_payments" USING btree ("date");--> statement-breakpoint
CREATE INDEX "invoice_payments_reference_no_idx" ON "invoice_payments" USING btree ("reference_no") WHERE "invoice_payments"."reference_no" is not null;--> statement-breakpoint
CREATE INDEX "invoice_payments_account_idx" ON "invoice_payments" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "invoices_patient_idx" ON "invoices" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "invoices_tenant_patient_created_idx" ON "invoices" USING btree ("tenant_id","patient_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_tenant_invoice_number_uq" ON "invoices" USING btree ("tenant_id","invoice_number") WHERE "invoices"."invoice_number" is not null;--> statement-breakpoint
CREATE INDEX "invoices_tenant_archived_created_idx" ON "invoices" USING btree ("tenant_id","archived","created_at");--> statement-breakpoint
CREATE INDEX "invoices_tenant_created_by_created_idx" ON "invoices" USING btree ("tenant_id","created_by_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "invoices_tenant_status_created_idx" ON "invoices" USING btree ("tenant_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "invoices_tenant_patient_status_idx" ON "invoices" USING btree ("tenant_id","patient_id","status");--> statement-breakpoint
CREATE INDEX "invoices_tenant_insurance_status_idx" ON "invoices" USING btree ("tenant_id","insurance_status");--> statement-breakpoint
CREATE INDEX "invoices_tenant_insurance_hmo_batch_idx" ON "invoices" USING btree ("tenant_id","insurance_hmo_id","insurance_batch_id");--> statement-breakpoint
CREATE INDEX "invoices_tenant_philhealth_status_served_on_idx" ON "invoices" USING btree ("tenant_id","philhealth_status","philhealth_served_on");--> statement-breakpoint
CREATE INDEX "invoices_tenant_created_status_idx" ON "invoices" USING btree ("tenant_id","created_at","status");--> statement-breakpoint
CREATE INDEX "invoices_tenant_visit_status_idx" ON "invoices" USING btree ("tenant_id","visit_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_tenant_bir_serial_no_uq" ON "invoices" USING btree ("tenant_id","bir_serial_no") WHERE "invoices"."bir_serial_no" is not null;--> statement-breakpoint
CREATE INDEX "invoices_tenant_bir_issued_at_idx" ON "invoices" USING btree ("tenant_id","bir_issued_at");--> statement-breakpoint
CREATE INDEX "invoices_insurance_batch_idx" ON "invoices" USING btree ("insurance_batch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_accounts_webhook_token_uq" ON "payment_accounts" USING btree ("webhook_token");--> statement-breakpoint
CREATE INDEX "payment_accounts_tenant_owner_doctor_idx" ON "payment_accounts" USING btree ("tenant_id","owner_type","doctor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_accounts_clinic_default_uq" ON "payment_accounts" USING btree ("tenant_id","owner_type") WHERE "payment_accounts"."is_default" and "payment_accounts"."doctor_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_accounts_doctor_default_uq" ON "payment_accounts" USING btree ("tenant_id","owner_type","doctor_id") WHERE "payment_accounts"."is_default" and "payment_accounts"."doctor_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "philhealth_case_rates_tenant_code_uq" ON "philhealth_case_rates" USING btree ("tenant_id","code");--> statement-breakpoint
CREATE INDEX "philhealth_case_rates_tenant_active_idx" ON "philhealth_case_rates" USING btree ("tenant_id","active");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_invoices_order_id_uq" ON "platform_invoices" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_invoices_serial_no_uq" ON "platform_invoices" USING btree ("serial_no") WHERE "platform_invoices"."serial_no" is not null;--> statement-breakpoint
CREATE INDEX "platform_invoices_status_idx" ON "platform_invoices" USING btree ("status");--> statement-breakpoint
CREATE INDEX "platform_invoices_tenant_paid_at_idx" ON "platform_invoices" USING btree ("tenant_id","paid_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_orders_order_id_uq" ON "subscription_orders" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "subscription_orders_tenant_idx" ON "subscription_orders" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "subscription_orders_gateway_id_idx" ON "subscription_orders" USING btree ("gateway_id") WHERE "subscription_orders"."gateway_id" is not null;--> statement-breakpoint
CREATE INDEX "subscription_orders_sponsorship_idx" ON "subscription_orders" USING btree ("sponsorship_id");--> statement-breakpoint
CREATE INDEX "subscription_orders_pending_created_idx" ON "subscription_orders" USING btree ("created_at") WHERE "subscription_orders"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "inventory_items_name_idx" ON "inventory_items" USING btree ("name");--> statement-breakpoint
CREATE INDEX "inventory_items_category_idx" ON "inventory_items" USING btree ("category");--> statement-breakpoint
CREATE INDEX "inventory_items_tenant_category_status_idx" ON "inventory_items" USING btree ("tenant_id","category","status");--> statement-breakpoint
CREATE INDEX "inventory_items_tenant_expiry_date_idx" ON "inventory_items" USING btree ("tenant_id","expiry_date");--> statement-breakpoint
CREATE INDEX "inventory_items_tenant_medicine_status_idx" ON "inventory_items" USING btree ("tenant_id","medicine_id","status");--> statement-breakpoint
CREATE INDEX "inventory_items_tenant_last_restocked_by_idx" ON "inventory_items" USING btree ("tenant_id","last_restocked_by_id");--> statement-breakpoint
CREATE INDEX "inventory_items_tenant_status_expiry_date_idx" ON "inventory_items" USING btree ("tenant_id","status","expiry_date");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_items_tenant_sku_uq" ON "inventory_items" USING btree ("tenant_id","sku") WHERE "inventory_items"."sku" is not null and "inventory_items"."sku" > '';--> statement-breakpoint
CREATE INDEX "inventory_movements_tenant_item_created_idx" ON "inventory_movements" USING btree ("tenant_id","item_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "inventory_movements_tenant_type_created_idx" ON "inventory_movements" USING btree ("tenant_id","type","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "inventory_movements_item_idx" ON "inventory_movements" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "inventory_movements_prescription_idx" ON "inventory_movements" USING btree ("prescription_id");--> statement-breakpoint
CREATE INDEX "medicines_name_idx" ON "medicines" USING btree ("name");--> statement-breakpoint
CREATE INDEX "medicines_category_idx" ON "medicines" USING btree ("category");--> statement-breakpoint
CREATE INDEX "medicines_tenant_category_active_idx" ON "medicines" USING btree ("tenant_id","category","active");--> statement-breakpoint
CREATE INDEX "medicines_tenant_active_idx" ON "medicines" USING btree ("tenant_id","active");--> statement-breakpoint
CREATE INDEX "medicines_tenant_requires_prescription_active_idx" ON "medicines" USING btree ("tenant_id","requires_prescription","active");--> statement-breakpoint
CREATE INDEX "medicines_tenant_controlled_substance_idx" ON "medicines" USING btree ("tenant_id","controlled_substance");--> statement-breakpoint
CREATE INDEX "products_user_idx" ON "products" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "products_medical_representative_idx" ON "products" USING btree ("medical_representative_id");--> statement-breakpoint
CREATE INDEX "products_name_idx" ON "products" USING btree ("name");--> statement-breakpoint
CREATE INDEX "products_category_idx" ON "products" USING btree ("category");--> statement-breakpoint
CREATE INDEX "products_status_idx" ON "products" USING btree ("status");--> statement-breakpoint
CREATE INDEX "products_tenant_user_status_idx" ON "products" USING btree ("tenant_id","user_id","status");--> statement-breakpoint
CREATE INDEX "products_tenant_category_status_idx" ON "products" USING btree ("tenant_id","category","status");--> statement-breakpoint
CREATE INDEX "services_code_idx" ON "services" USING btree ("code");--> statement-breakpoint
CREATE INDEX "services_name_idx" ON "services" USING btree ("name");--> statement-breakpoint
CREATE INDEX "services_category_idx" ON "services" USING btree ("category");--> statement-breakpoint
CREATE INDEX "services_active_idx" ON "services" USING btree ("active");--> statement-breakpoint
CREATE INDEX "services_tenant_category_active_idx" ON "services" USING btree ("tenant_id","category","active");--> statement-breakpoint
CREATE INDEX "services_tenant_active_idx" ON "services" USING btree ("tenant_id","active");--> statement-breakpoint
CREATE INDEX "services_tenant_requires_doctor_active_idx" ON "services" USING btree ("tenant_id","requires_doctor","active");--> statement-breakpoint
CREATE INDEX "medical_representative_payments_rep_idx" ON "medical_representative_payments" USING btree ("rep_id","position");--> statement-breakpoint
CREATE INDEX "medical_representative_visit_products_product_idx" ON "medical_representative_visit_products" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "medical_representative_visits_user_idx" ON "medical_representative_visits" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "medical_representative_visits_rep_idx" ON "medical_representative_visits" USING btree ("medical_representative_id");--> statement-breakpoint
CREATE INDEX "medical_representative_visits_clinic_name_idx" ON "medical_representative_visits" USING btree ("clinic_name");--> statement-breakpoint
CREATE INDEX "medical_representative_visits_date_idx" ON "medical_representative_visits" USING btree ("date");--> statement-breakpoint
CREATE INDEX "medical_representative_visits_status_idx" ON "medical_representative_visits" USING btree ("status");--> statement-breakpoint
CREATE INDEX "medical_representative_visits_tenant_user_date_idx" ON "medical_representative_visits" USING btree ("tenant_id","user_id","date" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "medical_representative_visits_clinic_date_status_idx" ON "medical_representative_visits" USING btree ("clinic_id","date","status") WHERE "medical_representative_visits"."clinic_id" is not null;--> statement-breakpoint
CREATE INDEX "medical_representative_visits_linked_clinic_idx" ON "medical_representative_visits" USING btree ("linked_clinic_id") WHERE "medical_representative_visits"."linked_clinic_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "medical_representatives_email_uq" ON "medical_representatives" USING btree ("email");--> statement-breakpoint
CREATE INDEX "medical_representatives_company_status_idx" ON "medical_representatives" USING btree ("company","status");--> statement-breakpoint
CREATE INDEX "medical_representatives_status_idx" ON "medical_representatives" USING btree ("status");--> statement-breakpoint
CREATE INDEX "medical_representatives_created_at_idx" ON "medical_representatives" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "medical_representatives_user_idx" ON "medical_representatives" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "medical_representatives_is_activated_idx" ON "medical_representatives" USING btree ("is_activated");--> statement-breakpoint
CREATE INDEX "medical_representatives_payment_status_idx" ON "medical_representatives" USING btree ("payment_status");--> statement-breakpoint
CREATE INDEX "medical_representatives_team_idx" ON "medical_representatives" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "medical_representatives_team_invite_team_idx" ON "medical_representatives" USING btree ("team_invite_team_id") WHERE "medical_representatives"."team_invite_team_id" is not null;--> statement-breakpoint
CREATE INDEX "medical_representatives_activation_token_hash_idx" ON "medical_representatives" USING btree ("activation_token_hash") WHERE "medical_representatives"."activation_token_hash" is not null;--> statement-breakpoint
CREATE INDEX "medical_representatives_verified_phone_idx" ON "medical_representatives" USING btree ("phone") WHERE "medical_representatives"."phone_verified_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "rep_access_requests_pending_uq" ON "rep_access_requests" USING btree ("tenant_id","medical_representative_id") WHERE "rep_access_requests"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "rep_access_requests_tenant_status_created_at_idx" ON "rep_access_requests" USING btree ("tenant_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "rep_access_requests_user_status_idx" ON "rep_access_requests" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "rep_access_requests_rep_idx" ON "rep_access_requests" USING btree ("medical_representative_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rep_ai_usages_user_month_uq" ON "rep_ai_usages" USING btree ("user_id","month");--> statement-breakpoint
CREATE UNIQUE INDEX "rep_app_signups_email_uq" ON "rep_app_signups" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "rep_app_signups_token_hash_uq" ON "rep_app_signups" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "rep_deliveries_user_created_at_idx" ON "rep_deliveries" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "rep_deliveries_visit_idx" ON "rep_deliveries" USING btree ("visit_id");--> statement-breakpoint
CREATE INDEX "rep_deliveries_clinic_status_created_at_idx" ON "rep_deliveries" USING btree ("clinic_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "rep_delivery_lines_delivery_idx" ON "rep_delivery_lines" USING btree ("delivery_id","position");--> statement-breakpoint
CREATE INDEX "rep_delivery_lines_product_idx" ON "rep_delivery_lines" USING btree ("product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rep_referral_codes_code_uq" ON "rep_referral_codes" USING btree ("code");--> statement-breakpoint
CREATE INDEX "rep_referral_codes_rep_created_at_idx" ON "rep_referral_codes" USING btree ("rep_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "rep_referral_codes_one_active_rep_code_uq" ON "rep_referral_codes" USING btree ("rep_id") WHERE "rep_referral_codes"."source" = 'rep' and "rep_referral_codes"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "rep_stock_links_tenant_product_unit_uq" ON "rep_stock_links" USING btree ("tenant_id","product_id","delivery_unit");--> statement-breakpoint
CREATE INDEX "rep_team_managers_user_idx" ON "rep_team_managers" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "rep_team_payments_team_idx" ON "rep_team_payments" USING btree ("team_id","position");--> statement-breakpoint
CREATE INDEX "rep_tenants_tenant_idx" ON "rep_tenants" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "conversation_members_user_idx" ON "conversation_members" USING btree ("user_id","conversation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_tenant_member_key_uq" ON "conversations" USING btree ("tenant_id","member_key");--> statement-breakpoint
CREATE INDEX "conversations_tenant_last_message_at_idx" ON "conversations" USING btree ("tenant_id","last_message_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "conversations_support_last_message_at_idx" ON "conversations" USING btree ("last_message_at" DESC NULLS LAST) WHERE "conversations"."kind" = 'support';--> statement-breakpoint
CREATE INDEX "message_hidden_for_user_idx" ON "message_hidden_for" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "messages_tenant_conversation_created_idx" ON "messages" USING btree ("tenant_id","conversation_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "messages_tenant_conversation_updated_idx" ON "messages" USING btree ("tenant_id","conversation_id","updated_at");--> statement-breakpoint
CREATE INDEX "messages_broadcast_idx" ON "messages" USING btree ("broadcast_id") WHERE "messages"."broadcast_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_preferences_user_uq" ON "notification_preferences" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "notifications_user_idx" ON "notifications" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "notifications_type_idx" ON "notifications" USING btree ("type");--> statement-breakpoint
CREATE INDEX "notifications_priority_idx" ON "notifications" USING btree ("priority");--> statement-breakpoint
CREATE INDEX "notifications_read_idx" ON "notifications" USING btree ("read");--> statement-breakpoint
CREATE INDEX "notifications_tenant_user_read_created_idx" ON "notifications" USING btree ("tenant_id","user_id","read","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "notifications_tenant_user_type_read_idx" ON "notifications" USING btree ("tenant_id","user_id","type","read");--> statement-breakpoint
CREATE INDEX "notifications_announcement_reads_idx" ON "notifications" USING btree (("metadata"->>'announcementId'),"read") WHERE "notifications"."metadata" ? 'announcementId';--> statement-breakpoint
CREATE INDEX "platform_announcement_tenants_tenant_idx" ON "platform_announcement_tenants" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "platform_announcements_created_at_idx" ON "platform_announcements" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "push_subscriptions_user_idx" ON "push_subscriptions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscriptions_endpoint_uq" ON "push_subscriptions" USING btree ("endpoint");--> statement-breakpoint
CREATE INDEX "push_subscriptions_tenant_user_idx" ON "push_subscriptions" USING btree ("tenant_id","user_id");--> statement-breakpoint
CREATE INDEX "sms_messages_tenant_status_created_idx" ON "sms_messages" USING btree ("tenant_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "sms_messages_patient_idx" ON "sms_messages" USING btree ("patient_id") WHERE "sms_messages"."patient_id" is not null;--> statement-breakpoint
CREATE INDEX "sms_preferences_tenant_idx" ON "sms_preferences" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sms_usage_tenant_month_uq" ON "sms_usage" USING btree ("tenant_id","month");--> statement-breakpoint
CREATE INDEX "support_broadcast_tenants_tenant_idx" ON "support_broadcast_tenants" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "support_broadcasts_created_at_idx" ON "support_broadcasts" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "support_request_replies_request_idx" ON "support_request_replies" USING btree ("support_request_id","position");--> statement-breakpoint
CREATE INDEX "support_requests_user_idx" ON "support_requests" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "support_requests_email_idx" ON "support_requests" USING btree ("email");--> statement-breakpoint
CREATE INDEX "support_requests_category_idx" ON "support_requests" USING btree ("category");--> statement-breakpoint
CREATE INDEX "support_requests_status_last_activity_idx" ON "support_requests" USING btree ("status","last_activity_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "support_requests_tenant_status_created_idx" ON "support_requests" USING btree ("tenant_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "support_requests_tenant_email_created_idx" ON "support_requests" USING btree ("tenant_id","email","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "support_requests_patient_kind_created_idx" ON "support_requests" USING btree ("patient_id","kind","created_at" DESC NULLS LAST) WHERE "support_requests"."patient_id" is not null;--> statement-breakpoint
CREATE INDEX "audit_log_archives_tenant_month_idx" ON "audit_log_archives" USING btree ("tenant_id","month" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_logs_user_timestamp_idx" ON "audit_logs" USING btree ("user_id","timestamp" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_logs_tenant_resource_timestamp_idx" ON "audit_logs" USING btree ("tenant_id","resource","resource_id","timestamp" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_logs_tenant_action_timestamp_idx" ON "audit_logs" USING btree ("tenant_id","action","timestamp" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_logs_tenant_data_subject_timestamp_idx" ON "audit_logs" USING btree ("tenant_id","data_subject","timestamp" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_logs_tenant_timestamp_idx" ON "audit_logs" USING btree ("tenant_id","timestamp" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "backup_records_status_idx" ON "backup_records" USING btree ("status");--> statement-breakpoint
CREATE INDEX "backup_records_tenant_created_idx" ON "backup_records" USING btree ("tenant_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_user_scope_key_uq" ON "idempotency_keys" USING btree ("user_id","scope","key");--> statement-breakpoint
CREATE UNIQUE INDEX "otp_challenges_scope_phone_uq" ON "otp_challenges" USING btree ("scope","phone_e164");--> statement-breakpoint
CREATE INDEX "otp_challenges_patient_idx" ON "otp_challenges" USING btree ("patient_id") WHERE "otp_challenges"."patient_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "platform_nonces_jti_uq" ON "platform_nonces" USING btree ("jti");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_settings_key_uq" ON "platform_settings" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "refresh_tokens_token_hash_uq" ON "refresh_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "refresh_tokens_family_idx" ON "refresh_tokens" USING btree ("family");--> statement-breakpoint
CREATE INDEX "refresh_tokens_subject_idx" ON "refresh_tokens" USING btree ("subject_id");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_status_next_attempt_idx" ON "webhook_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_tenant_endpoint_created_idx" ON "webhook_deliveries" USING btree ("tenant_id","endpoint_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "webhook_endpoints_tenant_enabled_idx" ON "webhook_endpoints" USING btree ("tenant_id","enabled");