CREATE TABLE "cabricode_team_members" (
	"team_id" uuid,
	"user_id" text,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_team_members_pkey" PRIMARY KEY("team_id","user_id"),
	CONSTRAINT "cabricode_team_members_role" CHECK ("role" in ('lead', 'member'))
);
--> statement-breakpoint
CREATE TABLE "cabricode_teams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "cabricode_team_members_user" ON "cabricode_team_members" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_teams_org_slug_uidx" ON "cabricode_teams" ("org_id","slug");--> statement-breakpoint
ALTER TABLE "cabricode_team_members" ADD CONSTRAINT "cabricode_team_members_team_id_cabricode_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "cabricode_teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_team_members" ADD CONSTRAINT "cabricode_team_members_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_teams" ADD CONSTRAINT "cabricode_teams_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;