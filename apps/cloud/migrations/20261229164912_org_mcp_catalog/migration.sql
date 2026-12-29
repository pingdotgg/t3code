CREATE TABLE "cabricode_org_mcp_servers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"transport" text NOT NULL,
	"config_json" jsonb NOT NULL,
	"policy_mode" text DEFAULT 'approved' NOT NULL,
	"description" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_org_mcp_servers_transport" CHECK ("transport" in ('stdio', 'http')),
	CONSTRAINT "cabricode_org_mcp_servers_policy_mode" CHECK ("policy_mode" in ('approved', 'required', 'blocked'))
);
--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "mcp_policy_mode" text DEFAULT 'unrestricted' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_org_mcp_servers_org_name_uidx" ON "cabricode_org_mcp_servers" ("org_id","name");--> statement-breakpoint
ALTER TABLE "cabricode_org_mcp_servers" ADD CONSTRAINT "cabricode_org_mcp_servers_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_mcp_servers" ADD CONSTRAINT "cabricode_org_mcp_servers_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_mcp_policy_mode" CHECK ("mcp_policy_mode" in ('unrestricted', 'allowlist'));