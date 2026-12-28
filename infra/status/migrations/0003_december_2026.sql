-- T3 Connect before this page existed, from the relay's own traces: 1,440 minutes a day, judged by
-- the same limits on the median time of a similar query and on failed relay requests.
INSERT INTO days (service, day, checks, problems, down) VALUES
  ('connect', '2026-12-07', 1440, 38, 37),
  ('connect', '2026-12-08', 1440, 0, 0),
  ('connect', '2026-12-09', 1440, 0, 0),
  ('connect', '2026-12-10', 1440, 0, 0),
  ('connect', '2026-12-11', 1440, 0, 0),
  ('connect', '2026-12-12', 1440, 0, 0),
  ('connect', '2026-12-13', 1440, 0, 0),
  ('connect', '2026-12-14', 1440, 0, 0),
  ('connect', '2026-12-15', 1440, 0, 0),
  ('connect', '2026-12-16', 1440, 0, 0),
  ('connect', '2026-12-17', 1440, 0, 0),
  ('connect', '2026-12-18', 1440, 0, 0),
  ('connect', '2026-12-19', 1440, 0, 0),
  ('connect', '2026-12-20', 1440, 0, 0),
  ('connect', '2026-12-21', 1440, 0, 0),
  ('connect', '2026-12-22', 1440, 0, 0),
  ('connect', '2026-12-23', 1440, 0, 0),
  ('connect', '2026-12-24', 1440, 0, 0),
  ('connect', '2026-12-25', 1440, 0, 0),
  ('connect', '2026-12-26', 1440, 12, 0),
  ('connect', '2026-12-27', 1440, 30, 104);

INSERT INTO incidents (id, service, level, started_at, resolved_at) VALUES
  (1, 'connect', 'down', unixepoch('2026-12-07 11:55') * 1000, unixepoch('2026-12-07 12:32') * 1000),
  (2, 'connect', 'down', unixepoch('2026-12-27 21:05') * 1000, unixepoch('2026-12-27 22:49') * 1000);

INSERT INTO updates (incident_id, at, body, author)
SELECT id, resolved_at,
  'Connecting to your machines from another device failed because our database was overloaded. This is fixed.',
  'backfill'
FROM incidents WHERE id IN (1, 2);
