CREATE TABLE "relay_activity_accounts" (
	"user_id" varchar(255) PRIMARY KEY,
	"mode" varchar(16) NOT NULL,
	"generation" integer NOT NULL,
	"delivered_generation" integer DEFAULT 0 NOT NULL,
	"revoked_generation" integer DEFAULT 0 NOT NULL,
	"changed_at" varchar(64) NOT NULL,
	"rollout_place" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_relay_activity_accounts_pending" ON "relay_activity_accounts" ("changed_at") WHERE "mode" <> 'off' and "delivered_generation" < "generation";--> statement-breakpoint
CREATE INDEX "idx_relay_activity_accounts_rollout" ON "relay_activity_accounts" ("mode","rollout_place");