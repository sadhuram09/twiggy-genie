CREATE TYPE "public"."challenge_status" AS ENUM('pending', 'acknowledged', 'invalidated');--> statement-breakpoint
CREATE TABLE "approval_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"cart_id" uuid NOT NULL,
	"cart_version" integer NOT NULL,
	"profile_version" integer NOT NULL,
	"lines_hash" "bytea" NOT NULL,
	"address_hash" "bytea" NOT NULL,
	"total_paise" integer NOT NULL,
	"code" text NOT NULL,
	"status" "challenge_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "approval_challenges_code_known" CHECK ("approval_challenges"."code" in ('over_default_budget', 'high_value_over_2000')),
	CONSTRAINT "approval_challenges_total_positive" CHECK ("approval_challenges"."total_paise" > 0),
	CONSTRAINT "approval_challenges_lines_hash_len" CHECK (octet_length("approval_challenges"."lines_hash") = 32),
	CONSTRAINT "approval_challenges_address_hash_len" CHECK (octet_length("approval_challenges"."address_hash") = 32),
	CONSTRAINT "approval_challenges_expiry_after_create" CHECK ("approval_challenges"."expires_at" > "approval_challenges"."created_at"),
	CONSTRAINT "approval_challenges_resolved_iff_not_pending" CHECK (("approval_challenges"."status" = 'pending') = ("approval_challenges"."resolved_at" is null))
);
--> statement-breakpoint
ALTER TABLE "addresses" ADD COLUMN "source" text DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE "carts" ADD COLUMN "explicit_limit_paise" integer;--> statement-breakpoint
ALTER TABLE "carts" ADD COLUMN "limit_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "status" "order_status" DEFAULT 'PLACED' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "status_updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "eta_minutes" smallint NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "estimated_delivery_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "cancel_reason" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "password_hash" text;--> statement-breakpoint
-- The referenced unique key must exist before the composite FK (drizzle-kit emits it later).
ALTER TABLE "carts" ADD CONSTRAINT "carts_id_user_key" UNIQUE("id","user_id");--> statement-breakpoint
ALTER TABLE "approval_challenges" ADD CONSTRAINT "approval_challenges_cart_owner_fk" FOREIGN KEY ("cart_id","user_id") REFERENCES "public"."carts"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_challenges_user_cart_idx" ON "approval_challenges" USING btree ("user_id","cart_id");--> statement-breakpoint
CREATE INDEX "orders_active_idx" ON "orders" USING btree ("status") WHERE "orders"."status" not in ('DELIVERED', 'CANCELLED');--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_key" ON "users" USING btree ("email");--> statement-breakpoint
ALTER TABLE "addresses" ADD CONSTRAINT "addresses_source_known" CHECK ("addresses"."source" in ('user', 'simulated'));--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_explicit_limit_valid" CHECK (("carts"."explicit_limit_paise" is null) = ("carts"."limit_set_at" is null) and coalesce("carts"."explicit_limit_paise" > 0, true));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_cancelled_iff_status" CHECK (("orders"."status" = 'CANCELLED') = ("orders"."cancelled_at" is not null));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_eta_range" CHECK ("orders"."eta_minutes" between 0 and 1440);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_cancel_reason_len" CHECK ("orders"."cancel_reason" is null or char_length("orders"."cancel_reason") <= 200);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_format" CHECK ("users"."email" is null or ("users"."email" = lower("users"."email") and char_length("users"."email") between 3 and 254 and "users"."email" like '%_@_%'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_credentials_by_origin" CHECK (("users"."origin" = 'web') = ("users"."email" is not null and "users"."password_hash" is not null) and ("users"."origin" = 'web' or ("users"."email" is null and "users"."password_hash" is null)));