-- What the last readings add up to. `recent` holds up to five, oldest first:
-- 0 working, 1 slow, 2 failing. A missed minute empties it.
CREATE TABLE services (
  service TEXT PRIMARY KEY CHECK (service IN ('connect', 'web', 'site')),
  checked_at INTEGER NOT NULL,
  recent TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('working', 'problems', 'down'))
) STRICT;

-- Minutes checked per UTC day, and how many of them were in each bad state.
CREATE TABLE days (
  service TEXT NOT NULL CHECK (service IN ('connect', 'web', 'site')),
  day TEXT NOT NULL,
  checks INTEGER NOT NULL,
  problems INTEGER NOT NULL,
  down INTEGER NOT NULL,
  PRIMARY KEY (service, day)
) STRICT, WITHOUT ROWID;
