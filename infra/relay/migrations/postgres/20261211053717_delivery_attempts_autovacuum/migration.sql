-- At the default 20% scale factor, autovacuum cleaned ~1.2M dead rows every ~3 h and wrote
-- ~2 GB of WAL in ~20 s. Commits wait on a synchronous replica, so every write stalled
-- behind it. Vacuuming at 1% spreads the same work into small runs every few minutes.
ALTER TABLE "relay_delivery_attempts" SET (autovacuum_vacuum_scale_factor = 0.01);
