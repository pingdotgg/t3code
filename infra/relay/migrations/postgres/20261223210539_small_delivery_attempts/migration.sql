-- Claims only matter until their job expires, 10 minutes after creation, but this table held
-- ~50M rows and grew faster than pruning removed them. Swap in an empty table under the same
-- name, so Workers from before and after the deploy keep sharing one place for claims.
-- The copy runs under the lock: a claim or completion it missed could repeat or block a send.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
CREATE TABLE "relay_delivery_attempts_next" (
	"id" varchar(36) NOT NULL,
	"created_at" varchar(64) NOT NULL,
	"user_id" varchar(255),
	"environment_id" varchar(191),
	"thread_id" varchar(512),
	"device_id" varchar(255),
	"kind" varchar(64) NOT NULL,
	"source_job_id" varchar(64) CONSTRAINT "relay_delivery_attempts_next_pkey" PRIMARY KEY,
	"token_suffix" varchar(16),
	"apns_status" integer,
	"apns_reason" text,
	"apns_id" varchar(128),
	"transport_error" text
) WITH (fillfactor = 80);--> statement-breakpoint
LOCK TABLE "relay_delivery_attempts" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
INSERT INTO "relay_delivery_attempts_next" ("id", "created_at", "user_id", "environment_id", "thread_id", "device_id", "kind", "source_job_id", "token_suffix", "apns_status", "apns_reason", "apns_id", "transport_error")
SELECT "id", "created_at", "user_id", "environment_id", "thread_id", "device_id", "kind", "source_job_id", "token_suffix", "apns_status", "apns_reason", "apns_id", "transport_error"
FROM "relay_delivery_attempts"
WHERE "source_job_id" IS NOT NULL
	AND "created_at" >= to_char((now() - interval '15 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');--> statement-breakpoint
ALTER TABLE "relay_delivery_attempts" RENAME TO "relay_delivery_attempts_legacy";--> statement-breakpoint
ALTER TABLE "relay_delivery_attempts_legacy" RENAME CONSTRAINT "relay_delivery_attempts_pkey" TO "relay_delivery_attempts_legacy_pkey";--> statement-breakpoint
ALTER TABLE "relay_delivery_attempts_next" RENAME TO "relay_delivery_attempts";--> statement-breakpoint
ALTER TABLE "relay_delivery_attempts" RENAME CONSTRAINT "relay_delivery_attempts_next_pkey" TO "relay_delivery_attempts_pkey";
