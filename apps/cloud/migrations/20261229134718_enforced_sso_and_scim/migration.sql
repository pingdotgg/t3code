CREATE TABLE "cabricode_scim_deactivations" (
	"org_id" text,
	"user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_scim_deactivations_pkey" PRIMARY KEY("org_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "cabricode_scim_group_members" (
	"group_id" uuid,
	"user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_scim_group_members_pkey" PRIMARY KEY("group_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "cabricode_scim_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"external_id" text,
	"display_name" text NOT NULL,
	"mapped_role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_scim_groups_role" CHECK ("mapped_role" in ('admin', 'member', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "cabricode_scim_identities" (
	"user_id" text PRIMARY KEY,
	"external_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_scim_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text,
	"name" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"last_used_at" timestamp(3) with time zone,
	"revoked_at" timestamp(3) with time zone,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_sso_group_mappings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_id" text NOT NULL,
	"group_name" text NOT NULL,
	"org_id" text NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_sso_group_mappings_role" CHECK ("role" in ('admin', 'member', 'viewer'))
);
--> statement-breakpoint
ALTER TABLE "cabricode_sso_providers" ADD COLUMN "enforce_sso" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_sso_providers" ADD COLUMN "group_claim" text DEFAULT 'groups' NOT NULL;--> statement-breakpoint
CREATE INDEX "cabricode_scim_deactivations_user" ON "cabricode_scim_deactivations" ("user_id");--> statement-breakpoint
CREATE INDEX "cabricode_scim_group_members_user" ON "cabricode_scim_group_members" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_scim_groups_name" ON "cabricode_scim_groups" ("org_id","display_name");--> statement-breakpoint
CREATE INDEX "cabricode_scim_identities_external" ON "cabricode_scim_identities" ("external_id");--> statement-breakpoint
CREATE INDEX "cabricode_scim_tokens_org" ON "cabricode_scim_tokens" ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_sso_group_mappings_once" ON "cabricode_sso_group_mappings" ("provider_id","group_name","org_id");--> statement-breakpoint
ALTER TABLE "cabricode_scim_deactivations" ADD CONSTRAINT "cabricode_scim_deactivations_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_scim_deactivations" ADD CONSTRAINT "cabricode_scim_deactivations_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_scim_group_members" ADD CONSTRAINT "cabricode_scim_group_members_pKuJwdmvQQeU_fkey" FOREIGN KEY ("group_id") REFERENCES "cabricode_scim_groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_scim_group_members" ADD CONSTRAINT "cabricode_scim_group_members_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_scim_groups" ADD CONSTRAINT "cabricode_scim_groups_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_scim_identities" ADD CONSTRAINT "cabricode_scim_identities_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_scim_tokens" ADD CONSTRAINT "cabricode_scim_tokens_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_scim_tokens" ADD CONSTRAINT "cabricode_scim_tokens_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_sso_group_mappings" ADD CONSTRAINT "cabricode_sso_group_mappings_VShsxsLebhpC_fkey" FOREIGN KEY ("provider_id") REFERENCES "cabricode_sso_providers"("provider_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_sso_group_mappings" ADD CONSTRAINT "cabricode_sso_group_mappings_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;