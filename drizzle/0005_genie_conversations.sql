CREATE TABLE "genie_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text,
	"state" jsonb NOT NULL,
	"state_version" integer DEFAULT 0 NOT NULL,
	"busy_until" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "genie_conversations_title_len" CHECK ("genie_conversations"."title" is null or char_length("genie_conversations"."title") <= 120),
	CONSTRAINT "genie_conversations_state_version" CHECK ("genie_conversations"."state_version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "genie_messages" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "genie_messages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"conversation_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"policy" text,
	"model" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"tool_calls" integer,
	"provider_ms" integer,
	"total_ms" integer,
	CONSTRAINT "genie_messages_conversation_seq" UNIQUE("conversation_id","seq"),
	CONSTRAINT "genie_messages_role" CHECK ("genie_messages"."role" in ('user', 'assistant')),
	CONSTRAINT "genie_messages_content_len" CHECK (char_length("genie_messages"."content") <= 8000),
	CONSTRAINT "genie_messages_seq" CHECK ("genie_messages"."seq" >= 1),
	CONSTRAINT "genie_messages_policy" CHECK ("genie_messages"."policy" is null or "genie_messages"."policy" ~ '^[A-F]$'),
	CONSTRAINT "genie_messages_usage_nonneg" CHECK (coalesce("genie_messages"."input_tokens", 0) >= 0 and coalesce("genie_messages"."output_tokens", 0) >= 0 and coalesce("genie_messages"."tool_calls", 0) >= 0 and coalesce("genie_messages"."provider_ms", 0) >= 0 and coalesce("genie_messages"."total_ms", 0) >= 0)
);
--> statement-breakpoint
ALTER TABLE "genie_conversations" ADD CONSTRAINT "genie_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "genie_messages" ADD CONSTRAINT "genie_messages_conversation_id_genie_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."genie_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "genie_conversations_user_updated_idx" ON "genie_conversations" USING btree ("user_id","updated_at");