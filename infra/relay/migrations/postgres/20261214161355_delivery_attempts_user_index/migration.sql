-- Account deletion removes a user's attempts by user_id, which scanned the whole table
-- (~9M rows, ~7 s per deletion). Alchemy runs migrations in a transaction, so CONCURRENTLY
-- is unavailable here: build this index concurrently on prod before deploying so this is a no-op.
CREATE INDEX IF NOT EXISTS "idx_relay_delivery_attempts_user" ON "relay_delivery_attempts" ("user_id");
