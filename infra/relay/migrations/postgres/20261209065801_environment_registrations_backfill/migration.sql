-- Separate from the column additions so their exclusive locks are released first. The updates
-- take row locks only; SET NOT NULL scans each table without rewriting it.
UPDATE "relay_environment_links" SET "registration_id" = gen_random_uuid() WHERE "registration_id" IS NULL;--> statement-breakpoint
ALTER TABLE "relay_environment_links" ALTER COLUMN "registration_id" SET NOT NULL;--> statement-breakpoint
UPDATE "relay_managed_endpoint_allocations" SET "allocation_id" = gen_random_uuid() WHERE "allocation_id" IS NULL;--> statement-breakpoint
ALTER TABLE "relay_managed_endpoint_allocations" ALTER COLUMN "allocation_id" SET NOT NULL;
