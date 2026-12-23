CREATE TABLE "relay_delivery_claims" (
	"source_job_id" varchar(64) PRIMARY KEY,
	"claimed_at" varchar(64) NOT NULL,
	"completed_at" varchar(64)
);
