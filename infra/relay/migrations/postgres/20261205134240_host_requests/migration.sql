CREATE TABLE "relay_host_requests" (
	"request_id" varchar(64) PRIMARY KEY,
	"environment_id" varchar(191) NOT NULL,
	"environment_public_key" text NOT NULL,
	"host_key_thumbprint" varchar(64) NOT NULL,
	"address_digest" varchar(64) NOT NULL,
	"invite_digest" varchar(64),
	"managed_tunnels_enabled" boolean NOT NULL,
	"reported_json" jsonb NOT NULL,
	"observed_json" jsonb,
	"status" varchar(16) NOT NULL,
	"approver_user_id" varchar(255),
	"created_at" varchar(64) NOT NULL,
	"last_seen_at" varchar(64) NOT NULL,
	"expires_at" varchar(64) NOT NULL,
	"decided_at" varchar(64)
);
--> statement-breakpoint
CREATE INDEX "idx_relay_host_requests_address" ON "relay_host_requests" ("address_digest","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_host_requests_active_key" ON "relay_host_requests" ("environment_id","host_key_thumbprint") WHERE "status" in ('pending', 'approved');--> statement-breakpoint
CREATE INDEX "idx_relay_host_requests_expires" ON "relay_host_requests" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_host_requests_invite" ON "relay_host_requests" ("invite_digest");