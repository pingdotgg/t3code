-- Attempts are now kept for minutes, so scans replace the created_at and user_id indexes, and the
-- job ID, which every claim looks up, becomes the primary key. Reusing its unique index avoids
-- building one while claims wait.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DROP INDEX "idx_relay_delivery_attempts_created";--> statement-breakpoint
DROP INDEX "idx_relay_delivery_attempts_user";--> statement-breakpoint
ALTER TABLE "relay_delivery_attempts" DROP CONSTRAINT "relay_delivery_attempts_pkey";--> statement-breakpoint
ALTER TABLE "relay_delivery_attempts" ADD CONSTRAINT "relay_delivery_attempts_pkey" PRIMARY KEY USING INDEX "idx_relay_delivery_attempts_source_job";
