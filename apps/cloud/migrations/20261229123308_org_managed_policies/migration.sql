CREATE TABLE "cabricode_org_policies" (
	"org_id" text PRIMARY KEY,
	"document_json" jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_org_policy_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"public_key_pem" text NOT NULL,
	"private_key_encrypted" text NOT NULL,
	"status" text NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp(3) with time zone,
	"revoked_at" timestamp(3) with time zone,
	CONSTRAINT "cabricode_org_policy_keys_status" CHECK ("status" in ('active', 'retiring', 'revoked'))
);
--> statement-breakpoint
CREATE INDEX "cabricode_org_policy_keys_org" ON "cabricode_org_policy_keys" ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_org_policy_keys_active" ON "cabricode_org_policy_keys" ("org_id") WHERE "status" = 'active';--> statement-breakpoint
ALTER TABLE "cabricode_org_policies" ADD CONSTRAINT "cabricode_org_policies_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_policies" ADD CONSTRAINT "cabricode_org_policies_updated_by_user_id_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_policy_keys" ADD CONSTRAINT "cabricode_org_policy_keys_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_policy_keys" ADD CONSTRAINT "cabricode_org_policy_keys_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;