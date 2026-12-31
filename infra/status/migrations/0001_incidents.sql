CREATE TABLE incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL CHECK (service IN ('connect', 'other')),
  level TEXT NOT NULL CHECK (level IN ('problems', 'down')),
  -- Null when nobody wrote one: the page then derives it from the level, so the two always agree.
  title TEXT CHECK (title IS NOT NULL OR service = 'connect'),
  started_at INTEGER NOT NULL,
  resolved_at INTEGER
) STRICT;

-- The apps read one T3 Connect status, so it can only have one open incident.
CREATE UNIQUE INDEX incidents_one_open_connect
  ON incidents (service) WHERE resolved_at IS NULL AND service = 'connect';

CREATE TABLE updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  at INTEGER NOT NULL,
  body TEXT NOT NULL,
  author TEXT NOT NULL
) STRICT;

CREATE INDEX updates_by_incident ON updates (incident_id, id);
