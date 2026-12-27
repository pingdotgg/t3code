CREATE TABLE "cabricode_shared_thread_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"title" text NOT NULL,
	"project_title" text NOT NULL,
	"created_by_user_id" text,
	"visibility" text NOT NULL,
	"share_token_hash" text,
	"snapshot_json" jsonb,
	"revoked_at" timestamp(3) with time zone,
	"expires_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_shared_thread_snapshots_visibility" CHECK (("visibility" = 'org' and "share_token_hash" is null) or ("visibility" = 'link' and "share_token_hash" is not null and "expires_at" is not null))
);
--> statement-breakpoint
CREATE INDEX "cabricode_shared_thread_snapshots_org" ON "cabricode_shared_thread_snapshots" ("org_id","created_at","id");--> statement-breakpoint
CREATE INDEX "cabricode_shared_thread_snapshots_expires" ON "cabricode_shared_thread_snapshots" ("expires_at") WHERE "snapshot_json" is not null;--> statement-breakpoint
ALTER TABLE "cabricode_shared_thread_snapshots" ADD CONSTRAINT "cabricode_shared_thread_snapshots_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id");--> statement-breakpoint
ALTER TABLE "cabricode_shared_thread_snapshots" ADD CONSTRAINT "cabricode_shared_thread_snapshots_AeR0j4omU6Iy_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;