CREATE TABLE "cabricode_thread_handoffs" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"title" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"from_user_id" text NOT NULL,
	"to_user_id" text,
	"to_team_id" uuid,
	"status" text DEFAULT 'open' NOT NULL,
	"resolved_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp(3) with time zone,
	CONSTRAINT "cabricode_thread_handoffs_recipient" CHECK (num_nonnulls("to_user_id", "to_team_id") = 1),
	CONSTRAINT "cabricode_thread_handoffs_status" CHECK ("status" in ('open', 'acknowledged', 'resolved')),
	CONSTRAINT "cabricode_thread_handoffs_environment_id" CHECK (length("environment_id") between 1 and 191 and "environment_id" !~ '[\u0001-\u001f\u007f-\u009f]'),
	CONSTRAINT "cabricode_thread_handoffs_thread_id" CHECK (length("thread_id") between 1 and 191 and "thread_id" !~ '[\u0001-\u001f\u007f-\u009f]'),
	CONSTRAINT "cabricode_thread_handoffs_title" CHECK (length("title") between 1 and 200),
	CONSTRAINT "cabricode_thread_handoffs_note" CHECK (length("note") <= 1000)
);
--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "allow_guest_links" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "max_guest_links_per_env" integer;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "max_guest_link_hours" integer;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "max_guest_permission" text DEFAULT 'prompt' NOT NULL;--> statement-breakpoint
CREATE INDEX "cabricode_thread_handoffs_to_user" ON "cabricode_thread_handoffs" ("org_id","to_user_id","status");--> statement-breakpoint
CREATE INDEX "cabricode_thread_handoffs_to_team" ON "cabricode_thread_handoffs" ("org_id","to_team_id","status");--> statement-breakpoint
CREATE INDEX "cabricode_thread_handoffs_from_user" ON "cabricode_thread_handoffs" ("org_id","from_user_id","created_at");--> statement-breakpoint
ALTER TABLE "cabricode_thread_handoffs" ADD CONSTRAINT "cabricode_thread_handoffs_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_thread_handoffs" ADD CONSTRAINT "cabricode_thread_handoffs_from_user_id_user_id_fkey" FOREIGN KEY ("from_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_thread_handoffs" ADD CONSTRAINT "cabricode_thread_handoffs_to_user_id_user_id_fkey" FOREIGN KEY ("to_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_thread_handoffs" ADD CONSTRAINT "cabricode_thread_handoffs_to_team_id_cabricode_teams_id_fkey" FOREIGN KEY ("to_team_id") REFERENCES "cabricode_teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_thread_handoffs" ADD CONSTRAINT "cabricode_thread_handoffs_resolved_by_user_id_user_id_fkey" FOREIGN KEY ("resolved_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_max_guest_links_per_env" CHECK ("max_guest_links_per_env" is null or ("max_guest_links_per_env" >= 1 and "max_guest_links_per_env" <= 100));--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_max_guest_link_hours" CHECK ("max_guest_link_hours" is null or ("max_guest_link_hours" >= 1 and "max_guest_link_hours" <= 720));--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_max_guest_permission" CHECK ("max_guest_permission" in ('read', 'prompt'));