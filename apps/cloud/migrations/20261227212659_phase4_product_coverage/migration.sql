CREATE TABLE "cabricode_issue_template_labels" (
	"template_id" text,
	"label_id" uuid,
	CONSTRAINT "cabricode_issue_template_labels_pkey" PRIMARY KEY("template_id","label_id")
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_templates" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid(),
	"scope_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"title_prefix" text,
	"body" text DEFAULT '' NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_pending_actor_revocations" (
	"endpoint_key" text,
	"actor" text,
	"org_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"request_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"reason" text NOT NULL,
	"queued_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	CONSTRAINT "cabricode_pending_actor_revocations_pkey" PRIMARY KEY("endpoint_key","actor")
);
--> statement-breakpoint
CREATE TABLE "cabricode_rate_limits" (
	"key" text PRIMARY KEY,
	"count" integer NOT NULL,
	"resets_at" timestamp(3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_sso_providers" (
	"provider_id" text PRIMARY KEY,
	"kind" text DEFAULT 'oidc' NOT NULL,
	"display_name" text NOT NULL,
	"issuer" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret_encrypted" text NOT NULL,
	"scopes" jsonb NOT NULL,
	"domains" jsonb NOT NULL,
	"trust_email_claim" boolean DEFAULT false NOT NULL,
	"auto_provision_org_id" text,
	"default_role" text DEFAULT 'member' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_sso_providers_kind" CHECK ("kind" = 'oidc'),
	CONSTRAINT "cabricode_sso_providers_role" CHECK ("default_role" in ('admin', 'member')),
	CONSTRAINT "cabricode_sso_providers_domains" CHECK (jsonb_array_length("domains") > 0)
);
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "suspended_reason" text;--> statement-breakpoint
ALTER TABLE "cabricode_issue_scopes" ADD COLUMN "archived_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_issue_scopes" ALTER COLUMN "workflow_states_json" SET DEFAULT '[{"kind":"backlog","category":"open","name":"Backlog"},{"kind":"unstarted","category":"open","name":"Todo"},{"kind":"started","category":"open","name":"In Progress"},{"kind":"started","category":"open","name":"In Review"},{"kind":"completed","category":"closed","name":"Done","closeReason":"completed"},{"kind":"canceled","category":"closed","name":"Canceled","closeReason":"canceled"}]';--> statement-breakpoint
CREATE INDEX "cabricode_issue_template_labels_label" ON "cabricode_issue_template_labels" ("label_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_issue_templates_name" ON "cabricode_issue_templates" ("scope_id",lower("name"));--> statement-breakpoint
CREATE INDEX "cabricode_pending_actor_revocations_queued" ON "cabricode_pending_actor_revocations" ("queued_at");--> statement-breakpoint
CREATE INDEX "cabricode_rate_limits_resets" ON "cabricode_rate_limits" ("resets_at");--> statement-breakpoint
ALTER TABLE "cabricode_issue_template_labels" ADD CONSTRAINT "cabricode_issue_template_labels_i9huvO8xwehR_fkey" FOREIGN KEY ("template_id") REFERENCES "cabricode_issue_templates"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_template_labels" ADD CONSTRAINT "cabricode_issue_template_labels_isbzVSnWtWwX_fkey" FOREIGN KEY ("label_id") REFERENCES "cabricode_issue_labels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_templates" ADD CONSTRAINT "cabricode_issue_templates_EUVG2dIzvDtK_fkey" FOREIGN KEY ("scope_id") REFERENCES "cabricode_issue_scopes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_pending_actor_revocations" ADD CONSTRAINT "cabricode_pending_actor_revocations_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id");--> statement-breakpoint
ALTER TABLE "cabricode_sso_providers" ADD CONSTRAINT "cabricode_sso_providers_iJcn0KiV61N0_fkey" FOREIGN KEY ("auto_provision_org_id") REFERENCES "organization"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_sso_providers" ADD CONSTRAINT "cabricode_sso_providers_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
-- Every state stored so far came from the defaults above, before they had a "kind".
UPDATE "cabricode_issue_scopes" SET "workflow_states_json" = (
	SELECT jsonb_agg(
		jsonb_build_object('kind', CASE
			WHEN state->>'category' = 'closed' THEN CASE
				WHEN lower(state->>'name') IN ('canceled', 'cancelled') THEN 'canceled'
				WHEN lower(state->>'name') IN ('done', 'completed') THEN 'completed'
				WHEN coalesce(state->>'closeReason', 'completed') <> 'completed' THEN 'canceled'
				ELSE 'completed'
			END
			WHEN lower(state->>'name') IN ('backlog', 'triage') THEN 'backlog'
			WHEN lower(state->>'name') IN ('in progress', 'in review') THEN 'started'
			ELSE 'unstarted'
		END) || state
		ORDER BY position
	)
	FROM jsonb_array_elements("workflow_states_json") WITH ORDINALITY AS states(state, position)
)
WHERE jsonb_array_length("workflow_states_json") > 0;
