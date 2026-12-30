CREATE TABLE "cabricode_org_skills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"team_id" uuid,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"kind" text NOT NULL,
	"content" text NOT NULL,
	"model_policy_json" text,
	"version" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_user_id" text,
	"updated_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_org_skills_kind" CHECK ("kind" in ('skill', 'prompt', 'agent_profile')),
	CONSTRAINT "cabricode_org_skills_slug" CHECK ("slug" ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
	CONSTRAINT "cabricode_org_skills_content" CHECK (octet_length("content") <= 131072)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_org_skills_org_slug_uidx" ON "cabricode_org_skills" ("org_id","slug");--> statement-breakpoint
CREATE INDEX "cabricode_org_skills_team" ON "cabricode_org_skills" ("team_id");--> statement-breakpoint
ALTER TABLE "cabricode_org_skills" ADD CONSTRAINT "cabricode_org_skills_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_skills" ADD CONSTRAINT "cabricode_org_skills_team_id_cabricode_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "cabricode_teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_skills" ADD CONSTRAINT "cabricode_org_skills_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_skills" ADD CONSTRAINT "cabricode_org_skills_updated_by_user_id_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;