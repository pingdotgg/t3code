CREATE TABLE IF NOT EXISTS notification_events (
  event_key TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'permanent_failure')),
  lease_id TEXT,
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
