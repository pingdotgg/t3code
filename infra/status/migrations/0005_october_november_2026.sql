-- 4 October to 30 November 2026, from issues and incident notes: the relay's traces don't go back this
-- far. A day counts as 1,440 minutes even though nothing checked them. Nothing below was a full
-- outage, so `down` stays 0.
WITH RECURSIVE dates (day) AS (
  SELECT '2026-10-04'
  UNION ALL
  SELECT date(day, '+1 day') FROM dates WHERE day < '2026-11-30'
)
INSERT INTO days (service, day, checks, problems, down)
SELECT 'connect', day, 1440,
  CASE
    WHEN day = '2026-10-04' THEN 350
    WHEN day = '2026-10-19' THEN 1080
    WHEN day = '2026-10-20' THEN 100
    ELSE 0
  END,
  0
FROM dates;

-- No fixed ids: a maintainer may have posted incidents since 0003.
INSERT INTO incidents (service, level, title, started_at, resolved_at) VALUES
  ('connect', 'problems', 'Turning on T3 Connect often failed',
    unixepoch('2026-09-25 00:19') * 1000, unixepoch('2026-10-04 05:50') * 1000),
  ('connect', 'problems', 'Linking and reconnecting machines often failed',
    unixepoch('2026-10-19 06:00') * 1000, unixepoch('2026-10-20 01:40') * 1000);

INSERT INTO updates (incident_id, at, body, author)
SELECT id, resolved_at,
  CASE started_at
    WHEN unixepoch('2026-09-25 00:19') * 1000 THEN
      'Turning on T3 Connect often failed because of a bug in how we talked to our database. This is fixed.'
    ELSE
      'Linking new machines and reconnecting ones that had been offline often failed because Cloudflare, which T3 Connect runs on, limited our requests. Cloudflare raised the limit, and we now send fewer requests.'
  END,
  'backfill'
FROM incidents
WHERE service = 'connect' AND started_at IN (
  unixepoch('2026-09-25 00:19') * 1000,
  unixepoch('2026-10-19 06:00') * 1000
);
