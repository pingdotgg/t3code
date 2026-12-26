CREATE TABLE "relay_host_request_addresses" (
	"user_id" varchar(255) PRIMARY KEY,
	"digests" jsonb NOT NULL,
	"expires_at" varchar(64) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "relay_host_requests" ADD COLUMN "network_digest" varchar(64);