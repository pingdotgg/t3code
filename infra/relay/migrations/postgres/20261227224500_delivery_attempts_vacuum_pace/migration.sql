-- Commits wait on a synchronous replica, so a vacuum that writes WAL in a burst stalls every
-- write. A 1% scale factor let those bursts grow with the table. Start vacuums at a fixed number
-- of dead rows, and cap them at ~8 MB/s of dirtied pages (10 pages every 10 ms) at any size.
ALTER TABLE "relay_delivery_attempts" SET (
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_threshold = 50000,
  autovacuum_vacuum_cost_delay = 10,
  autovacuum_vacuum_cost_limit = 200
);
