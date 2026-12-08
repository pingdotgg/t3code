ALTER TABLE "relay_environment_links" ADD COLUMN "registration_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_environment_links" ADD COLUMN "cleanup_allocation_id" uuid;--> statement-breakpoint
ALTER TABLE "relay_managed_endpoint_allocations" ADD COLUMN "allocation_id" uuid DEFAULT gen_random_uuid() NOT NULL;