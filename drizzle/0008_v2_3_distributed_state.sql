CREATE TABLE "idempotency_keys" (
	"user_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"key_hash" "bytea" NOT NULL,
	"request_hash" "bytea" NOT NULL,
	"status" text NOT NULL,
	"conversation_id" uuid,
	"lease_epoch" bigint,
	"response_status" smallint,
	"response" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "idempotency_keys_user_id_scope_key_hash_pk" PRIMARY KEY("user_id","scope","key_hash"),
	CONSTRAINT "idempotency_keys_scope" CHECK ("idempotency_keys"."scope" in ('cart.mutation', 'genie.message', 'genie.action', 'genie.preview')),
	CONSTRAINT "idempotency_keys_status" CHECK ("idempotency_keys"."status" in ('in_progress', 'completed', 'interrupted')),
	CONSTRAINT "idempotency_keys_key_len" CHECK (octet_length("idempotency_keys"."key_hash") = 32),
	CONSTRAINT "idempotency_keys_request_len" CHECK (octet_length("idempotency_keys"."request_hash") = 32),
	CONSTRAINT "idempotency_keys_completed_response" CHECK ("idempotency_keys"."status" = 'in_progress' or "idempotency_keys"."response" is not null),
	CONSTRAINT "idempotency_keys_response_size" CHECK ("idempotency_keys"."response" is null or pg_column_size("idempotency_keys"."response") <= 65536)
);
--> statement-breakpoint
CREATE TABLE "rate_limit_buckets" (
	"name" text NOT NULL,
	"key_hash" "bytea" NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"hits" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rate_limit_buckets_name_key_hash_window_start_pk" PRIMARY KEY("name","key_hash","window_start"),
	CONSTRAINT "rate_limit_buckets_key_len" CHECK (octet_length("rate_limit_buckets"."key_hash") = 32),
	CONSTRAINT "rate_limit_buckets_hits" CHECK ("rate_limit_buckets"."hits" > 0)
);
--> statement-breakpoint
ALTER TABLE "auth_tokens" ADD COLUMN "lease_conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "auth_tokens" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "genie_conversations" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "genie_conversations" ADD COLUMN "lease_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_conversation_id_genie_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."genie_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idempotency_keys_expires_idx" ON "idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "rate_limit_buckets_expires_idx" ON "rate_limit_buckets" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_lease_conversation_id_genie_conversations_id_fk" FOREIGN KEY ("lease_conversation_id") REFERENCES "public"."genie_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_lease_binding" CHECK (("auth_tokens"."lease_conversation_id" is null) = ("auth_tokens"."lease_token" is null) and ("auth_tokens"."lease_token" is null or "auth_tokens"."kind" = 'genie'));--> statement-breakpoint
ALTER TABLE "genie_conversations" ADD CONSTRAINT "genie_conversations_lease_epoch" CHECK ("genie_conversations"."lease_epoch" >= 0);