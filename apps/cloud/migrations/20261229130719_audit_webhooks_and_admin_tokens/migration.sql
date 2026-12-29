CREATE TABLE "cabricode_admin_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text,
	"name" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"scopes_json" jsonb NOT NULL,
	"expires_at" timestamp(3) with time zone,
	"last_used_at" timestamp(3) with time zone,
	"revoked_at" timestamp(3) with time zone,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"webhook_id" uuid NOT NULL,
	"audit_log_id" uuid,
	"event_action" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"response_status" integer,
	"last_error" text,
	"next_attempt_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_webhook_deliveries_status" CHECK ("status" in ('pending', 'delivered', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "cabricode_webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"secret_encrypted" text NOT NULL,
	"events_json" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_delivered_at" timestamp(3) with time zone,
	"last_error" text,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "cabricode_admin_tokens_org" ON "cabricode_admin_tokens" ("org_id");--> statement-breakpoint
CREATE INDEX "cabricode_webhook_deliveries_webhook" ON "cabricode_webhook_deliveries" ("webhook_id","created_at");--> statement-breakpoint
CREATE INDEX "cabricode_webhook_deliveries_due" ON "cabricode_webhook_deliveries" ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "cabricode_webhook_deliveries_audit_log" ON "cabricode_webhook_deliveries" ("audit_log_id");--> statement-breakpoint
CREATE INDEX "cabricode_webhooks_org" ON "cabricode_webhooks" ("org_id");--> statement-breakpoint
ALTER TABLE "cabricode_admin_tokens" ADD CONSTRAINT "cabricode_admin_tokens_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_admin_tokens" ADD CONSTRAINT "cabricode_admin_tokens_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_webhook_deliveries" ADD CONSTRAINT "cabricode_webhook_deliveries_lXloMPX5ISzP_fkey" FOREIGN KEY ("webhook_id") REFERENCES "cabricode_webhooks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_webhook_deliveries" ADD CONSTRAINT "cabricode_webhook_deliveries_brHehmKOIT4v_fkey" FOREIGN KEY ("audit_log_id") REFERENCES "cabricode_audit_logs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_webhooks" ADD CONSTRAINT "cabricode_webhooks_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_webhooks" ADD CONSTRAINT "cabricode_webhooks_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;