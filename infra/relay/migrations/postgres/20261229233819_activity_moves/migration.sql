ALTER TABLE "relay_activity_accounts" ADD COLUMN "moved_at" varchar(64);--> statement-breakpoint
ALTER TABLE "relay_activity_accounts" ADD COLUMN "move_generation" integer DEFAULT 0 NOT NULL;