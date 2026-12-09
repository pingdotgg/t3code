-- Nullable first with a separate default: adding a volatile default would rewrite both tables
-- under an exclusive lock. The next migration backfills existing rows and sets NOT NULL.
ALTER TABLE "relay_environment_links" ADD COLUMN "registration_id" uuid;--> statement-breakpoint
ALTER TABLE "relay_environment_links" ALTER COLUMN "registration_id" SET DEFAULT gen_random_uuid();--> statement-breakpoint
ALTER TABLE "relay_environment_links" ADD COLUMN "cleanup_allocation_id" uuid;--> statement-breakpoint
ALTER TABLE "relay_managed_endpoint_allocations" ADD COLUMN "allocation_id" uuid;--> statement-breakpoint
ALTER TABLE "relay_managed_endpoint_allocations" ALTER COLUMN "allocation_id" SET DEFAULT gen_random_uuid();--> statement-breakpoint
-- Every revived link is a new registration, whichever worker version wrote it: a new id, a fresh
-- linkedAt, and no cleanup owed. Refreshes of an active row do not fire this.
CREATE FUNCTION "relay_environment_links_revive"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.registration_id IS NOT DISTINCT FROM OLD.registration_id THEN
    NEW.registration_id := gen_random_uuid();
  END IF;
  IF NEW.created_at IS NOT DISTINCT FROM OLD.created_at THEN
    NEW.created_at := CASE
      WHEN NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN NEW.updated_at
      ELSE to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    END;
  END IF;
  NEW.cleanup_allocation_id := NULL;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "relay_environment_links_revive"
  BEFORE UPDATE ON "relay_environment_links"
  FOR EACH ROW
  WHEN (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL)
  EXECUTE FUNCTION "relay_environment_links_revive"();
