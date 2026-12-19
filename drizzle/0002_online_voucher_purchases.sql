CREATE TABLE "voucher_purchases" (
	"id" char(24) PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"email" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"days" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"code_encrypted" text NOT NULL,
	"checkout_session_id" text,
	"payment_id" text,
	"paid_amount" numeric(12, 2),
	"paid_at" timestamp with time zone,
	"activation_code_id" char(24),
	"emailed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voucher_purchases_status_chk" CHECK ("voucher_purchases"."status" in ('pending', 'paid')),
	CONSTRAINT "voucher_purchases_amount_chk" CHECK ("voucher_purchases"."amount" >= 0),
	CONSTRAINT "voucher_purchases_days_chk" CHECK ("voucher_purchases"."days" >= 1)
);
--> statement-breakpoint
ALTER TABLE "activation_codes" ALTER COLUMN "batch_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "activation_codes" ALTER COLUMN "tenant_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "activation_codes" ADD COLUMN "purchase_id" char(24);--> statement-breakpoint
ALTER TABLE "voucher_purchases" ADD CONSTRAINT "voucher_purchases_activation_code_id_activation_codes_id_fk" FOREIGN KEY ("activation_code_id") REFERENCES "public"."activation_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "voucher_purchases_token_uq" ON "voucher_purchases" USING btree ("token");--> statement-breakpoint
CREATE INDEX "voucher_purchases_status_created_idx" ON "voucher_purchases" USING btree ("status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "voucher_purchases_email_created_idx" ON "voucher_purchases" USING btree ("email","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "voucher_purchases_status_paid_idx" ON "voucher_purchases" USING btree ("status","paid_at");--> statement-breakpoint
ALTER TABLE "activation_codes" ADD CONSTRAINT "activation_codes_purchase_id_voucher_purchases_id_fk" FOREIGN KEY ("purchase_id") REFERENCES "public"."voucher_purchases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activation_codes_purchase_idx" ON "activation_codes" USING btree ("purchase_id") WHERE "activation_codes"."purchase_id" is not null;--> statement-breakpoint
ALTER TABLE "activation_codes" ADD CONSTRAINT "activation_codes_owner_chk" CHECK (("activation_codes"."batch_id" is not null and "activation_codes"."tenant_id" is not null) or "activation_codes"."purchase_id" is not null);