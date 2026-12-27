import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE workspace_profiles (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL CHECK (length(trim(name)) > 0),
      description TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '#64748b',
      settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
      position INTEGER NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `;
  yield* sql`
    INSERT INTO workspace_profiles (id, name, position, settings_json)
    VALUES ('default', 'Default', 0, '{}')
  `;
  // A projection can be replaced within one transaction. Keep the binding across the
  // delete/insert pair and reject incomplete rebuilds at commit.
  yield* sql`
    CREATE TABLE profile_projects (
      project_id TEXT PRIMARY KEY NOT NULL REFERENCES projection_projects(project_id) DEFERRABLE INITIALLY DEFERRED,
      profile_id TEXT NOT NULL REFERENCES workspace_profiles(id) ON DELETE RESTRICT
    )
  `;
  yield* sql`CREATE INDEX profile_projects_by_profile ON profile_projects(profile_id)`;
  yield* sql`
    INSERT INTO profile_projects (project_id, profile_id)
    SELECT project_id, 'default' FROM projection_projects
  `;
  yield* sql`
    CREATE TRIGGER profile_project_default AFTER INSERT ON projection_projects
    WHEN NOT EXISTS (SELECT 1 FROM profile_projects WHERE project_id = NEW.project_id)
    BEGIN
      INSERT INTO profile_projects (project_id, profile_id) VALUES (NEW.project_id, 'default');
    END
  `;
  // An empty destination can be rebound between command validation and the event transaction.
  yield* sql`
    CREATE TRIGGER prevent_cross_profile_thread_move
    BEFORE UPDATE OF project_id ON orchestration_v2_projection_threads
    WHEN OLD.project_id <> NEW.project_id AND NOT EXISTS (
      SELECT 1 FROM profile_projects a JOIN profile_projects b ON a.profile_id = b.profile_id
      WHERE a.project_id = OLD.project_id AND b.project_id = NEW.project_id
    )
    BEGIN
      SELECT RAISE(ABORT, 'Threads cannot move between profiles.');
    END
  `;
  yield* sql`
    CREATE VIEW workspace_profile_threads AS
      SELECT t.thread_id, t.project_id, p.profile_id
      FROM orchestration_v2_projection_threads t
      JOIN profile_projects p ON p.project_id = t.project_id
  `;
});
