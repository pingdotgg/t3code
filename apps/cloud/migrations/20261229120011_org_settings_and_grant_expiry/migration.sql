CREATE TABLE "cabricode_org_settings" (
	"org_id" text PRIMARY KEY,
	"allow_public_share_links" boolean DEFAULT true NOT NULL,
	"max_share_link_days" integer,
	"default_grant_max_hours" integer,
	"allow_member_api_keys" boolean DEFAULT true NOT NULL,
	"usage_reporting_enabled" boolean DEFAULT false NOT NULL,
	"updated_by_user_id" text,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_org_settings_max_share_link_days" CHECK ("max_share_link_days" is null or "max_share_link_days" in (1, 7, 30)),
	CONSTRAINT "cabricode_org_settings_default_grant_max_hours" CHECK ("default_grant_max_hours" is null or ("default_grant_max_hours" >= 1 and "default_grant_max_hours" <= 8760))
);
--> statement-breakpoint
ALTER TABLE "cabricode_environment_grants" ADD COLUMN "expires_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_updated_by_user_id_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;