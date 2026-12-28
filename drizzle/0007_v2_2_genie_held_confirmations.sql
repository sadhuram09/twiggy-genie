CREATE TABLE "genie_held_confirmations" (
	"conversation_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"confirmation_row_id" uuid NOT NULL,
	"key_id" text NOT NULL,
	"iv" "bytea" NOT NULL,
	"sealed" "bytea" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "genie_held_confirmations_iv_len" CHECK (octet_length("genie_held_confirmations"."iv") = 12),
	CONSTRAINT "genie_held_confirmations_sealed_len" CHECK (octet_length("genie_held_confirmations"."sealed") between 17 and 4096),
	CONSTRAINT "genie_held_confirmations_key_id" CHECK ("genie_held_confirmations"."key_id" ~ '^[A-Za-z0-9_-]{1,32}$')
);
--> statement-breakpoint
ALTER TABLE "genie_held_confirmations" ADD CONSTRAINT "genie_held_confirmations_conversation_id_genie_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."genie_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "genie_held_confirmations" ADD CONSTRAINT "genie_held_confirmations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "genie_held_confirmations" ADD CONSTRAINT "genie_held_confirmations_confirmation_row_id_confirmations_id_fk" FOREIGN KEY ("confirmation_row_id") REFERENCES "public"."confirmations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "genie_held_confirmations_expires_idx" ON "genie_held_confirmations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "genie_held_confirmations_user_idx" ON "genie_held_confirmations" USING btree ("user_id");