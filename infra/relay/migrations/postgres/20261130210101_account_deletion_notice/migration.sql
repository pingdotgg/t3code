ALTER TABLE "relay_account_deletions" ADD COLUMN "notify_email" varchar(320);--> statement-breakpoint
ALTER TABLE "relay_account_deletions" ADD COLUMN "notify_failed_at" varchar(64);