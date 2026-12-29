ALTER TABLE "cabricode_environment_links" ADD COLUMN "ownership_mode" text DEFAULT 'personal' NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "host_subject_user_id" text;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "server_version" text;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "os_platform" text;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "hostname" text;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "policy_fingerprint" text;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "policy_organization" text;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "active_providers_json" jsonb;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD COLUMN "last_heartbeat_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD CONSTRAINT "cabricode_environment_links_ownership_mode" CHECK ("ownership_mode" in ('personal', 'org'));