CREATE TABLE "cabricode_mint_key_manifests" (
	"generation" integer PRIMARY KEY,
	"manifest" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cabricode_mint_keys" ADD COLUMN "revoked_at" timestamp(3) with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_mint_keys_active" ON "cabricode_mint_keys" (("retired_at" is null)) WHERE "retired_at" is null;--> statement-breakpoint
ALTER TABLE "cabricode_mint_keys" ADD CONSTRAINT "cabricode_mint_keys_revoked" CHECK ("revoked_at" is null or "retired_at" is not null);