CREATE TABLE "relay_delivery_claims" (
	"source_job_id" varchar(64) PRIMARY KEY,
	"claimed_at" varchar(64) NOT NULL,
	"completed_at" varchar(64)
);
--> statement-breakpoint
ALTER TABLE "relay_live_activities" ADD COLUMN "last_delivery_job_created_at" varchar(64);