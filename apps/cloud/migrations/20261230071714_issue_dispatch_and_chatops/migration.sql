CREATE TABLE "cabricode_chatops_endpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"scope_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"secret_encrypted" text NOT NULL,
	"default_rule_id" uuid,
	"default_label" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_chatops_endpoints_provider" CHECK ("provider" in ('slack', 'generic')),
	CONSTRAINT "cabricode_chatops_endpoints_name" CHECK (length("name") between 1 and 120)
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_dispatch_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"scope_id" uuid NOT NULL,
	"name" text NOT NULL,
	"trigger_type" text NOT NULL,
	"trigger_label" text,
	"target_environment_id" text NOT NULL,
	"prompt_template" text NOT NULL,
	"default_provider" text,
	"default_model" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_issue_dispatch_rules_name" CHECK (length("name") between 1 and 120),
	CONSTRAINT "cabricode_issue_dispatch_rules_trigger" CHECK ("trigger_type" in ('manual', 'issue_created', 'label_added')),
	CONSTRAINT "cabricode_issue_dispatch_rules_label" CHECK (("trigger_type" = 'label_added') = ("trigger_label" is not null)),
	CONSTRAINT "cabricode_issue_dispatch_rules_prompt" CHECK (length("prompt_template") between 1 and 8192),
	CONSTRAINT "cabricode_issue_dispatch_rules_provider" CHECK (length("default_provider") <= 64),
	CONSTRAINT "cabricode_issue_dispatch_rules_model" CHECK (length("default_model") <= 128)
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_dispatches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"rule_id" uuid,
	"org_id" text NOT NULL,
	"scope_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"environment_id" text NOT NULL,
	"thread_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger_source" text NOT NULL,
	"prompt_rendered" text NOT NULL,
	"default_provider" text,
	"default_model" text,
	"requested_by_user_id" text,
	"error_message" text,
	"dispatched_at" timestamp(3) with time zone,
	"completed_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_issue_dispatches_status" CHECK ("status" in ('queued', 'dispatched', 'running', 'completed', 'failed', 'cancelled')),
	CONSTRAINT "cabricode_issue_dispatches_source" CHECK ("trigger_source" in ('manual', 'auto_rule', 'chatops')),
	CONSTRAINT "cabricode_issue_dispatches_error" CHECK (length("error_message") <= 500)
);
--> statement-breakpoint
CREATE INDEX "cabricode_chatops_endpoints_org" ON "cabricode_chatops_endpoints" ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "cabricode_chatops_endpoints_scope" ON "cabricode_chatops_endpoints" ("scope_id");--> statement-breakpoint
CREATE INDEX "cabricode_chatops_endpoints_rule" ON "cabricode_chatops_endpoints" ("default_rule_id");--> statement-breakpoint
CREATE INDEX "cabricode_chatops_endpoints_creator" ON "cabricode_chatops_endpoints" ("created_by_user_id");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatch_rules_org" ON "cabricode_issue_dispatch_rules" ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatch_rules_scope" ON "cabricode_issue_dispatch_rules" ("scope_id","trigger_type");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatch_rules_creator" ON "cabricode_issue_dispatch_rules" ("created_by_user_id");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatches_org" ON "cabricode_issue_dispatches" ("org_id","status","created_at");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatches_environment" ON "cabricode_issue_dispatches" ("environment_id","status","created_at");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatches_issue" ON "cabricode_issue_dispatches" ("issue_id","created_at");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatches_rule" ON "cabricode_issue_dispatches" ("rule_id");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatches_scope" ON "cabricode_issue_dispatches" ("scope_id","created_at");--> statement-breakpoint
CREATE INDEX "cabricode_issue_dispatches_requester" ON "cabricode_issue_dispatches" ("requested_by_user_id");--> statement-breakpoint
ALTER TABLE "cabricode_chatops_endpoints" ADD CONSTRAINT "cabricode_chatops_endpoints_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_chatops_endpoints" ADD CONSTRAINT "cabricode_chatops_endpoints_lh9QNKbRz2GW_fkey" FOREIGN KEY ("scope_id") REFERENCES "cabricode_issue_scopes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_chatops_endpoints" ADD CONSTRAINT "cabricode_chatops_endpoints_nQT72vGG7PEJ_fkey" FOREIGN KEY ("default_rule_id") REFERENCES "cabricode_issue_dispatch_rules"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_chatops_endpoints" ADD CONSTRAINT "cabricode_chatops_endpoints_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD CONSTRAINT "cabricode_issue_dispatch_rules_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD CONSTRAINT "cabricode_issue_dispatch_rules_G8KZDFGxbl5J_fkey" FOREIGN KEY ("scope_id") REFERENCES "cabricode_issue_scopes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatch_rules" ADD CONSTRAINT "cabricode_issue_dispatch_rules_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD CONSTRAINT "cabricode_issue_dispatches_ylDkSjQzIBYo_fkey" FOREIGN KEY ("rule_id") REFERENCES "cabricode_issue_dispatch_rules"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD CONSTRAINT "cabricode_issue_dispatches_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD CONSTRAINT "cabricode_issue_dispatches_OB9bKxnIicgJ_fkey" FOREIGN KEY ("scope_id") REFERENCES "cabricode_issue_scopes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD CONSTRAINT "cabricode_issue_dispatches_issue_id_cabricode_issues_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "cabricode_issues"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_dispatches" ADD CONSTRAINT "cabricode_issue_dispatches_requested_by_user_id_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;