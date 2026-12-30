CREATE TABLE "cabricode_mfa_challenges" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"purpose" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_mfa_challenges_purpose" CHECK ("purpose" = 'sign_in')
);
--> statement-breakpoint
CREATE TABLE "cabricode_saml_assertions" (
	"assertion_id" text PRIMARY KEY,
	"provider_id" text NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_saml_group_mappings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_id" text NOT NULL,
	"group_name" text NOT NULL,
	"org_id" text NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_saml_group_mappings_role" CHECK ("role" in ('admin', 'member', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "cabricode_saml_providers" (
	"provider_id" text PRIMARY KEY,
	"display_name" text NOT NULL,
	"entity_id" text NOT NULL,
	"sso_url" text NOT NULL,
	"certificate_pem" text NOT NULL,
	"domains" jsonb NOT NULL,
	"group_attribute" text,
	"auto_provision_org_id" text,
	"default_role" text DEFAULT 'member' NOT NULL,
	"enforce_sso" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_saml_providers_id" CHECK ("provider_id" ~ '^[a-z0-9][a-z0-9-]{1,47}$'),
	CONSTRAINT "cabricode_saml_providers_role" CHECK ("default_role" in ('admin', 'member', 'viewer')),
	CONSTRAINT "cabricode_saml_providers_domains" CHECK (jsonb_array_length("domains") > 0)
);
--> statement-breakpoint
CREATE TABLE "cabricode_user_mfa" (
	"user_id" text PRIMARY KEY,
	"secret_encrypted" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_used_step" bigint,
	"verified_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_user_mfa_backup_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" text NOT NULL,
	"code_hash" text NOT NULL,
	"used_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "auth_method" text;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "require_mfa_for_password_users" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "session_max_age_days" integer;--> statement-breakpoint
CREATE INDEX "cabricode_mfa_challenges_user" ON "cabricode_mfa_challenges" ("user_id");--> statement-breakpoint
CREATE INDEX "cabricode_mfa_challenges_expires" ON "cabricode_mfa_challenges" ("expires_at");--> statement-breakpoint
CREATE INDEX "cabricode_saml_assertions_expires" ON "cabricode_saml_assertions" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_saml_group_mappings_once" ON "cabricode_saml_group_mappings" ("provider_id","group_name","org_id");--> statement-breakpoint
CREATE INDEX "cabricode_user_mfa_backup_codes_user" ON "cabricode_user_mfa_backup_codes" ("user_id","used_at");--> statement-breakpoint
ALTER TABLE "cabricode_mfa_challenges" ADD CONSTRAINT "cabricode_mfa_challenges_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_saml_assertions" ADD CONSTRAINT "cabricode_saml_assertions_sN9cLJoFKYkY_fkey" FOREIGN KEY ("provider_id") REFERENCES "cabricode_saml_providers"("provider_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_saml_group_mappings" ADD CONSTRAINT "cabricode_saml_group_mappings_xh5VpktRfM1u_fkey" FOREIGN KEY ("provider_id") REFERENCES "cabricode_saml_providers"("provider_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_saml_group_mappings" ADD CONSTRAINT "cabricode_saml_group_mappings_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_saml_providers" ADD CONSTRAINT "cabricode_saml_providers_PN5HUVgL1oq6_fkey" FOREIGN KEY ("auto_provision_org_id") REFERENCES "organization"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_saml_providers" ADD CONSTRAINT "cabricode_saml_providers_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_user_mfa" ADD CONSTRAINT "cabricode_user_mfa_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_user_mfa_backup_codes" ADD CONSTRAINT "cabricode_user_mfa_backup_codes_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_session_max_age_days" CHECK ("session_max_age_days" is null or ("session_max_age_days" >= 1 and "session_max_age_days" <= 90));