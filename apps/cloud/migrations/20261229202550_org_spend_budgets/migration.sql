CREATE TABLE "cabricode_org_budgets" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"scope_type" text NOT NULL,
	"scope_id" text,
	"monthly_usd_limit_micros" bigint,
	"monthly_token_limit" bigint,
	"warn_at_percent" integer DEFAULT 80 NOT NULL,
	"soft_wall_enabled" boolean DEFAULT true NOT NULL,
	"last_warn_month" text,
	"last_exceeded_month" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_org_budgets_name" CHECK (char_length("name") between 1 and 120),
	CONSTRAINT "cabricode_org_budgets_scope" CHECK (("scope_type" = 'org' and "scope_id" is null) or ("scope_type" in ('team', 'user') and "scope_id" is not null)),
	CONSTRAINT "cabricode_org_budgets_usd_limit" CHECK ("monthly_usd_limit_micros" > 0),
	CONSTRAINT "cabricode_org_budgets_token_limit" CHECK ("monthly_token_limit" > 0),
	CONSTRAINT "cabricode_org_budgets_any_limit" CHECK ("monthly_usd_limit_micros" is not null or "monthly_token_limit" is not null),
	CONSTRAINT "cabricode_org_budgets_warn_at" CHECK ("warn_at_percent" between 1 and 99)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_org_budgets_scope_uidx" ON "cabricode_org_budgets" ("org_id","scope_type",coalesce("scope_id", ''));--> statement-breakpoint
ALTER TABLE "cabricode_org_budgets" ADD CONSTRAINT "cabricode_org_budgets_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_budgets" ADD CONSTRAINT "cabricode_org_budgets_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;