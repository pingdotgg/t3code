CREATE TABLE IF NOT EXISTS environment_link_revisions (
  environment_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (environment_id, user_id)
);
