-- Claims only matter until their job expires, 10 minutes after creation, but this table held
-- ~50M rows and grew faster than pruning removed them. Emptying it in place keeps one table for
-- every Worker version, so account deletion cannot miss rows during a deploy or rollback.
-- The cost is that a job being redelivered at this moment may notify twice.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
TRUNCATE TABLE "relay_delivery_attempts";--> statement-breakpoint
DROP INDEX "idx_relay_delivery_attempts_source_job";--> statement-breakpoint
DROP INDEX "idx_relay_delivery_attempts_created";--> statement-breakpoint
DROP INDEX "idx_relay_delivery_attempts_user";--> statement-breakpoint
ALTER TABLE "relay_delivery_attempts" DROP CONSTRAINT "relay_delivery_attempts_pkey";--> statement-breakpoint
ALTER TABLE "relay_delivery_attempts" ADD PRIMARY KEY ("source_job_id");--> statement-breakpoint
-- 1% was for the 50M-row table; here it would vacuum about every minute.
ALTER TABLE "relay_delivery_attempts" RESET (autovacuum_vacuum_scale_factor);
