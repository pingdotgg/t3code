ALTER TABLE "relay_environment_links" ADD COLUMN "link_kind" varchar(16) DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_environment_links" ADD COLUMN "last_used_at" varchar(64);--> statement-breakpoint
CREATE INDEX "idx_relay_environment_links_active_sandbox_last_used" ON "relay_environment_links" ("last_used_at") WHERE "link_kind" = 'sandbox' and "revoked_at" is null;--> statement-breakpoint
-- No link has a usage record yet: start every active one at now, so nothing is unlinked until it
-- has gone a full retention window from this migration without use.
UPDATE "relay_environment_links"
SET "last_used_at" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE "revoked_at" IS NULL AND "last_used_at" IS NULL;--> statement-breakpoint
-- Links made before the relay recorded who made them: a sandbox only by the label sbxctl gives its
-- server (`sbx-<name>` or `sbx <name>`, as sandboxNameFromLabel in packages/contracts/src/sandbox.ts
-- reads it), on a managed tunnel, and not made from a phone. Anything else stays manual.
UPDATE "relay_environment_links"
SET "link_kind" = 'sandbox'
WHERE "revoked_at" IS NULL
  AND "link_kind" = 'manual'
  AND "managed_tunnels_enabled"
  AND "endpoint_provider_kind" = 'cloudflare_tunnel'
  AND "created_by_device_id" IS NULL
  AND "environment_label" ~* '^\s*sbx(\s+|-)\s*\S';
