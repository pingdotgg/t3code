ALTER TABLE "relay_environment_links" ADD COLUMN "direct_access_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_environment_links" ADD COLUMN "routes" jsonb;--> statement-breakpoint
ALTER TABLE "relay_environment_links" ADD COLUMN "routes_updated_at" varchar(64);