CREATE TABLE "tool_audit" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tool_audit_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"request_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"token_kind" "token_kind" NOT NULL,
	"tool" text NOT NULL,
	"protocol_era" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"duration_ms" integer NOT NULL,
	"ok" boolean NOT NULL,
	"error_code" text,
	"order_id" text,
	CONSTRAINT "tool_audit_tool_name" CHECK ("tool_audit"."tool" ~ '^[a-z_]{1,40}$'),
	CONSTRAINT "tool_audit_era" CHECK ("tool_audit"."protocol_era" in ('legacy', 'modern')),
	CONSTRAINT "tool_audit_duration" CHECK ("tool_audit"."duration_ms" >= 0),
	CONSTRAINT "tool_audit_request_id_len" CHECK (char_length("tool_audit"."request_id") between 1 and 64),
	CONSTRAINT "tool_audit_error_code" CHECK ("tool_audit"."error_code" is null or "tool_audit"."error_code" ~ '^[A-Z_]{1,40}$'),
	CONSTRAINT "tool_audit_ok_iff_no_error" CHECK ("tool_audit"."ok" = ("tool_audit"."error_code" is null)),
	CONSTRAINT "tool_audit_order_id" CHECK ("tool_audit"."order_id" is null or "tool_audit"."order_id" ~ '^ord_[A-Za-z0-9_-]{16,40}$')
);
--> statement-breakpoint
ALTER TABLE "tool_audit" ADD CONSTRAINT "tool_audit_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tool_audit_user_started_idx" ON "tool_audit" USING btree ("user_id","started_at");