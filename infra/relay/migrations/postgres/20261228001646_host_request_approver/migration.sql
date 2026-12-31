-- Migrations run in a transaction, so CONCURRENTLY is unavailable. The build blocks writes to this
-- small table for milliseconds. If its lock is not free in 2 s, fail the deploy instead of queueing
-- every write behind the wait; deploying again retries it.
SET LOCAL lock_timeout = '2s';
CREATE INDEX "idx_relay_host_requests_approver" ON "relay_host_requests" ("approver_user_id") WHERE "status" = 'approved';
