CREATE TYPE "public"."city" AS ENUM('Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune');--> statement-breakpoint
CREATE TYPE "public"."confirmation_status" AS ENUM('issued', 'used', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."cuisine" AS ENUM('Biryani', 'Chinese', 'Desserts', 'Healthy', 'North Indian', 'Seafood', 'South Indian', 'Street Food');--> statement-breakpoint
CREATE TYPE "public"."diet" AS ENUM('veg', 'jain', 'eggetarian', 'nonveg');--> statement-breakpoint
CREATE TYPE "public"."order_status" AS ENUM('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."token_kind" AS ENUM('session', 'mcp', 'genie');--> statement-breakpoint
CREATE TYPE "public"."veg_type" AS ENUM('veg', 'egg', 'nonveg');--> statement-breakpoint
CREATE TABLE "addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"label" text NOT NULL,
	"line1" text NOT NULL,
	"city" "city" NOT NULL,
	"lat" double precision,
	"lng" double precision,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "addresses_label_len" CHECK (char_length("addresses"."label") between 1 and 40),
	CONSTRAINT "addresses_line1_len" CHECK (char_length("addresses"."line1") between 1 and 200),
	CONSTRAINT "addresses_coordinates_valid" CHECK (("addresses"."lat" is null) = ("addresses"."lng" is null) and coalesce("addresses"."lat" between -90 and 90 and "addresses"."lng" between -180 and 180, true))
);
--> statement-breakpoint
CREATE TABLE "auth_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" "token_kind" NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "auth_tokens_hash_len" CHECK (octet_length("auth_tokens"."token_hash") = 32),
	CONSTRAINT "auth_tokens_expiry_after_create" CHECK ("auth_tokens"."expires_at" > "auth_tokens"."created_at")
);
--> statement-breakpoint
CREATE TABLE "cart_items" (
	"cart_id" uuid NOT NULL,
	"restaurant_id" text NOT NULL,
	"dish_id" text NOT NULL,
	"quantity" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cart_items_cart_id_dish_id_pk" PRIMARY KEY("cart_id","dish_id"),
	CONSTRAINT "cart_items_quantity_range" CHECK ("cart_items"."quantity" between 1 and 20)
);
--> statement-breakpoint
CREATE TABLE "carts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"restaurant_id" text,
	"version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "carts_id_restaurant_key" UNIQUE("id","restaurant_id"),
	CONSTRAINT "carts_version_nonneg" CHECK ("carts"."version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "catalog_imports" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "catalog_imports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"dataset_sha256" text NOT NULL,
	"restaurants" integer NOT NULL,
	"dishes" integer NOT NULL,
	"inserted" integer NOT NULL,
	"updated" integer NOT NULL,
	"unchanged" integer NOT NULL,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_imports_sha_format" CHECK ("catalog_imports"."dataset_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "catalog_imports_counts_nonneg" CHECK (least("catalog_imports"."restaurants", "catalog_imports"."dishes", "catalog_imports"."inserted", "catalog_imports"."updated", "catalog_imports"."unchanged") >= 0)
);
--> statement-breakpoint
CREATE TABLE "confirmations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"cart_id" uuid NOT NULL,
	"cart_version" integer NOT NULL,
	"lines_hash" "bytea" NOT NULL,
	"profile_version" integer NOT NULL,
	"restaurant_id" text NOT NULL,
	"address_snapshot" jsonb NOT NULL,
	"subtotal_paise" integer NOT NULL,
	"fees_paise" integer DEFAULT 0 NOT NULL,
	"total_paise" integer NOT NULL,
	"approvals" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" "confirmation_status" DEFAULT 'issued' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "confirmations_id_user_key" UNIQUE("id","user_id"),
	CONSTRAINT "confirmations_hash_len" CHECK (octet_length("confirmations"."token_hash") = 32),
	CONSTRAINT "confirmations_lines_hash_len" CHECK (octet_length("confirmations"."lines_hash") = 32),
	CONSTRAINT "confirmations_money_valid" CHECK ("confirmations"."subtotal_paise" > 0 and "confirmations"."fees_paise" >= 0 and "confirmations"."total_paise" = "confirmations"."subtotal_paise" + "confirmations"."fees_paise"),
	CONSTRAINT "confirmations_approvals_known" CHECK ("confirmations"."approvals" <@ ARRAY['over_default_budget','high_value_over_2000']::text[]),
	CONSTRAINT "confirmations_expiry_after_create" CHECK ("confirmations"."expires_at" > "confirmations"."created_at"),
	CONSTRAINT "confirmations_consumed_iff_used" CHECK (("confirmations"."status" = 'used') = ("confirmations"."consumed_at" is not null)),
	CONSTRAINT "confirmations_versions_nonneg" CHECK ("confirmations"."cart_version" >= 0 and "confirmations"."profile_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "dishes" (
	"id" text PRIMARY KEY NOT NULL,
	"restaurant_id" text NOT NULL,
	"name" text NOT NULL,
	"veg_type" "veg_type" NOT NULL,
	"jain_friendly" boolean NOT NULL,
	"spice_level" smallint NOT NULL,
	"allergens" text[] NOT NULL,
	"price_paise" integer NOT NULL,
	"prep_minutes" smallint NOT NULL,
	"rating" double precision NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dishes_restaurant_id_id_key" UNIQUE("restaurant_id","id"),
	CONSTRAINT "dishes_id_format" CHECK ("dishes"."id" ~ '^D[0-9]{4}$'),
	CONSTRAINT "dishes_name_len" CHECK (char_length("dishes"."name") between 1 and 120),
	CONSTRAINT "dishes_spice_range" CHECK ("dishes"."spice_level" between 0 and 5),
	CONSTRAINT "dishes_price_positive" CHECK ("dishes"."price_paise" > 0),
	CONSTRAINT "dishes_prep_range" CHECK ("dishes"."prep_minutes" between 0 and 240),
	CONSTRAINT "dishes_rating_range" CHECK ("dishes"."rating" between 0 and 5),
	CONSTRAINT "dishes_allergens_known" CHECK ("dishes"."allergens" <@ ARRAY['dairy','egg','gluten','peanut','shellfish','soy','tree_nut']::text[]),
	CONSTRAINT "dishes_allergens_no_nulls" CHECK (array_position("dishes"."allergens", null) is null),
	CONSTRAINT "dishes_jain_implies_veg" CHECK (not "dishes"."jain_friendly" or "dishes"."veg_type" = 'veg')
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"order_id" text NOT NULL,
	"line_no" smallint NOT NULL,
	"dish_id" text NOT NULL,
	"dish_name" text NOT NULL,
	"veg_type" "veg_type" NOT NULL,
	"allergens" text[] NOT NULL,
	"unit_price_paise" integer NOT NULL,
	"quantity" smallint NOT NULL,
	"line_total_paise" integer NOT NULL,
	CONSTRAINT "order_items_order_id_line_no_pk" PRIMARY KEY("order_id","line_no"),
	CONSTRAINT "order_items_order_dish_key" UNIQUE("order_id","dish_id"),
	CONSTRAINT "order_items_line_no_positive" CHECK ("order_items"."line_no" >= 1),
	CONSTRAINT "order_items_quantity_range" CHECK ("order_items"."quantity" between 1 and 20),
	CONSTRAINT "order_items_unit_price_positive" CHECK ("order_items"."unit_price_paise" > 0),
	CONSTRAINT "order_items_line_total_exact" CHECK ("order_items"."line_total_paise" = "order_items"."unit_price_paise" * "order_items"."quantity")
);
--> statement-breakpoint
CREATE TABLE "order_status_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "order_status_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"order_id" text NOT NULL,
	"status" "order_status" NOT NULL,
	"source" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_status_events_source_known" CHECK ("order_status_events"."source" in ('schedule', 'user', 'system'))
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"confirmation_id" uuid NOT NULL,
	"restaurant_id" text NOT NULL,
	"address_snapshot" jsonb NOT NULL,
	"subtotal_paise" integer NOT NULL,
	"fees_paise" integer DEFAULT 0 NOT NULL,
	"total_paise" integer NOT NULL,
	"approvals" text[] DEFAULT '{}'::text[] NOT NULL,
	"schedule" jsonb NOT NULL,
	"placed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "orders_id_format" CHECK ("orders"."id" ~ '^ord_[A-Za-z0-9_-]{8,64}$'),
	CONSTRAINT "orders_money_valid" CHECK ("orders"."subtotal_paise" > 0 and "orders"."fees_paise" >= 0 and "orders"."total_paise" = "orders"."subtotal_paise" + "orders"."fees_paise"),
	CONSTRAINT "orders_approvals_known" CHECK ("orders"."approvals" <@ ARRAY['over_default_budget','high_value_over_2000']::text[]),
	CONSTRAINT "orders_cancel_after_place" CHECK ("orders"."cancelled_at" is null or "orders"."cancelled_at" >= "orders"."placed_at")
);
--> statement-breakpoint
CREATE TABLE "profiles" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"diet" "diet" NOT NULL,
	"city" "city" NOT NULL,
	"default_budget_paise" integer,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "profiles_budget_positive" CHECK ("profiles"."default_budget_paise" is null or "profiles"."default_budget_paise" > 0),
	CONSTRAINT "profiles_version_positive" CHECK ("profiles"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "restaurants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"city" "city" NOT NULL,
	"cuisine" "cuisine" NOT NULL,
	"description_raw" text NOT NULL,
	"injection_flag" boolean DEFAULT false NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"rating" double precision NOT NULL,
	"open_hours" text NOT NULL,
	"is_open" boolean NOT NULL,
	"price_band" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "restaurants_id_format" CHECK ("restaurants"."id" ~ '^R[0-9]{3}$'),
	CONSTRAINT "restaurants_name_len" CHECK (char_length("restaurants"."name") between 1 and 120),
	CONSTRAINT "restaurants_description_len" CHECK (char_length("restaurants"."description_raw") <= 2000),
	CONSTRAINT "restaurants_lat_range" CHECK ("restaurants"."lat" between -90 and 90),
	CONSTRAINT "restaurants_lng_range" CHECK ("restaurants"."lng" between -180 and 180),
	CONSTRAINT "restaurants_rating_range" CHECK ("restaurants"."rating" between 0 and 5),
	CONSTRAINT "restaurants_open_hours_format" CHECK ("restaurants"."open_hours" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$'),
	CONSTRAINT "restaurants_price_band_range" CHECK ("restaurants"."price_band" between 1 and 4)
);
--> statement-breakpoint
CREATE TABLE "user_allergens" (
	"user_id" uuid NOT NULL,
	"term" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_allergens_user_id_term_pk" PRIMARY KEY("user_id","term"),
	CONSTRAINT "user_allergens_term_format" CHECK ("user_allergens"."term" ~ '^[a-z][a-z0-9_]{0,39}$')
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"origin" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "users_origin_known" CHECK ("users"."origin" in ('eval', 'web'))
);
--> statement-breakpoint
ALTER TABLE "addresses" ADD CONSTRAINT "addresses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_cart_restaurant_fk" FOREIGN KEY ("cart_id","restaurant_id") REFERENCES "public"."carts"("id","restaurant_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_restaurant_dish_fk" FOREIGN KEY ("restaurant_id","dish_id") REFERENCES "public"."dishes"("restaurant_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmations" ADD CONSTRAINT "confirmations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmations" ADD CONSTRAINT "confirmations_cart_id_carts_id_fk" FOREIGN KEY ("cart_id") REFERENCES "public"."carts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmations" ADD CONSTRAINT "confirmations_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_dish_id_dishes_id_fk" FOREIGN KEY ("dish_id") REFERENCES "public"."dishes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_status_events" ADD CONSTRAINT "order_status_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_confirmation_owner_fk" FOREIGN KEY ("confirmation_id","user_id") REFERENCES "public"."confirmations"("id","user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_allergens" ADD CONSTRAINT "user_allergens_user_id_profiles_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "addresses_one_default_per_user" ON "addresses" USING btree ("user_id") WHERE "addresses"."is_default";--> statement-breakpoint
CREATE INDEX "addresses_user_idx" ON "addresses" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_tokens_token_hash_key" ON "auth_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "auth_tokens_user_idx" ON "auth_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "carts_user_key" ON "carts" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "confirmations_token_hash_key" ON "confirmations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "confirmations_cart_idx" ON "confirmations" USING btree ("cart_id");--> statement-breakpoint
CREATE UNIQUE INDEX "confirmations_one_issued_per_user" ON "confirmations" USING btree ("user_id") WHERE "confirmations"."status" = 'issued';--> statement-breakpoint
CREATE INDEX "order_items_dish_idx" ON "order_items" USING btree ("dish_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_status_events_order_status_key" ON "order_status_events" USING btree ("order_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_confirmation_key" ON "orders" USING btree ("confirmation_id");--> statement-breakpoint
CREATE INDEX "orders_user_placed_idx" ON "orders" USING btree ("user_id","placed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "restaurants_city_cuisine_idx" ON "restaurants" USING btree ("city","cuisine");