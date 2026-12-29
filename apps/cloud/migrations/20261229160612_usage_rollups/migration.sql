CREATE TABLE "cabricode_usage_rollups" (
	"org_id" text,
	"user_id" text,
	"environment_id" text,
	"bucket_date" text,
	"provider" text,
	"model" text,
	"turn_count" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_tokens" bigint DEFAULT 0 NOT NULL,
	"estimated_cost_usd_micros" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_usage_rollups_pkey" PRIMARY KEY("org_id","user_id","environment_id","bucket_date","provider","model"),
	CONSTRAINT "cabricode_usage_rollups_bucket_date" CHECK ("bucket_date" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
	CONSTRAINT "cabricode_usage_rollups_turn_count" CHECK ("turn_count" >= 0),
	CONSTRAINT "cabricode_usage_rollups_input_tokens" CHECK ("input_tokens" >= 0),
	CONSTRAINT "cabricode_usage_rollups_output_tokens" CHECK ("output_tokens" >= 0),
	CONSTRAINT "cabricode_usage_rollups_cache_read_tokens" CHECK ("cache_read_tokens" >= 0),
	CONSTRAINT "cabricode_usage_rollups_cache_write_tokens" CHECK ("cache_write_tokens" >= 0),
	CONSTRAINT "cabricode_usage_rollups_estimated_cost" CHECK ("estimated_cost_usd_micros" >= 0)
);
--> statement-breakpoint
CREATE INDEX "cabricode_usage_rollups_org_date" ON "cabricode_usage_rollups" ("org_id","bucket_date");--> statement-breakpoint
CREATE INDEX "cabricode_usage_rollups_user" ON "cabricode_usage_rollups" ("user_id");--> statement-breakpoint
ALTER TABLE "cabricode_usage_rollups" ADD CONSTRAINT "cabricode_usage_rollups_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_usage_rollups" ADD CONSTRAINT "cabricode_usage_rollups_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;