CREATE TABLE "cabricode_sandbox_instances" (
	"id" text PRIMARY KEY,
	"template_id" text,
	"org_id" text NOT NULL,
	"requested_by_user_id" text NOT NULL,
	"label" text NOT NULL,
	"repo_url" text,
	"branch" text,
	"environment_id" text,
	"external_id" text,
	"status" text NOT NULL,
	"idle_expires_at" timestamp(3) with time zone NOT NULL,
	"max_expires_at" timestamp(3) with time zone NOT NULL,
	"last_activity_at" timestamp(3) with time zone NOT NULL,
	"error_message" text,
	"stopped_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_sandbox_instances_status" CHECK ("status" in ('provisioning', 'running', 'stopping', 'stopped', 'failed')),
	CONSTRAINT "cabricode_sandbox_instances_label" CHECK (char_length("label") between 1 and 120),
	CONSTRAINT "cabricode_sandbox_instances_branch" CHECK (char_length("branch") <= 120),
	CONSTRAINT "cabricode_sandbox_instances_error" CHECK (char_length("error_message") <= 500)
);
--> statement-breakpoint
CREATE TABLE "cabricode_sandbox_templates" (
	"id" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"driver" text NOT NULL,
	"provisioner_url" text NOT NULL,
	"secret_encrypted" text NOT NULL,
	"config_json" text NOT NULL,
	"max_concurrent_per_user" integer DEFAULT 2 NOT NULL,
	"max_concurrent_per_org" integer DEFAULT 10 NOT NULL,
	"default_grant_access_level" text DEFAULT 'operate' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_sandbox_templates_name" CHECK (char_length("name") between 1 and 120),
	CONSTRAINT "cabricode_sandbox_templates_slug_form" CHECK ("slug" ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
	CONSTRAINT "cabricode_sandbox_templates_description" CHECK (char_length("description") <= 500),
	CONSTRAINT "cabricode_sandbox_templates_driver" CHECK ("driver" in ('webhook')),
	CONSTRAINT "cabricode_sandbox_templates_per_user" CHECK ("max_concurrent_per_user" between 1 and 20),
	CONSTRAINT "cabricode_sandbox_templates_per_org" CHECK ("max_concurrent_per_org" between 1 and 500),
	CONSTRAINT "cabricode_sandbox_templates_access" CHECK ("default_grant_access_level" in ('connect', 'operate', 'admin'))
);
--> statement-breakpoint
CREATE INDEX "cabricode_sandbox_instances_org" ON "cabricode_sandbox_instances" ("org_id","status");--> statement-breakpoint
CREATE INDEX "cabricode_sandbox_instances_requester" ON "cabricode_sandbox_instances" ("org_id","requested_by_user_id","status");--> statement-breakpoint
CREATE INDEX "cabricode_sandbox_instances_idle" ON "cabricode_sandbox_instances" ("status","idle_expires_at");--> statement-breakpoint
CREATE INDEX "cabricode_sandbox_instances_lifetime" ON "cabricode_sandbox_instances" ("status","max_expires_at");--> statement-breakpoint
CREATE INDEX "cabricode_sandbox_instances_template" ON "cabricode_sandbox_instances" ("template_id");--> statement-breakpoint
CREATE INDEX "cabricode_sandbox_instances_user" ON "cabricode_sandbox_instances" ("requested_by_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_sandbox_templates_slug" ON "cabricode_sandbox_templates" ("org_id","slug");--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_instances" ADD CONSTRAINT "cabricode_sandbox_instances_xzBtiDFlFj3j_fkey" FOREIGN KEY ("template_id") REFERENCES "cabricode_sandbox_templates"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_instances" ADD CONSTRAINT "cabricode_sandbox_instances_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_instances" ADD CONSTRAINT "cabricode_sandbox_instances_requested_by_user_id_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_templates" ADD CONSTRAINT "cabricode_sandbox_templates_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_sandbox_templates" ADD CONSTRAINT "cabricode_sandbox_templates_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;