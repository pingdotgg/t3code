import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A binding must outlive its task until the remote remove has been accepted.
  yield* sql`CREATE TABLE trogon_task_schedules (
    task_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    schedule_id TEXT NOT NULL UNIQUE,
    definition TEXT NOT NULL,
    created_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('create','pause','resume','remove','active','paused')),
    command_id TEXT NOT NULL,
    retired INTEGER NOT NULL DEFAULT 0,
    active_from TEXT,
    last_sequence TEXT NOT NULL DEFAULT '0',
    last_at TEXT,
    running_sequence TEXT,
    running_at TEXT
  ) STRICT`;
  if (
    !(yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_tasks'`).length
  )
    return;
  yield* sql`CREATE TRIGGER trogon_task_deleted AFTER DELETE ON scheduled_tasks BEGIN
    UPDATE trogon_task_schedules SET retired = 1 WHERE task_id = OLD.task_id;
  END`;
  yield* sql`CREATE TRIGGER trogon_task_changed AFTER UPDATE OF schedule_json, enabled ON scheduled_tasks
    WHEN OLD.schedule_json <> NEW.schedule_json OR OLD.enabled <> NEW.enabled BEGIN
    UPDATE trogon_task_schedules SET
      retired = CASE WHEN OLD.schedule_json <> NEW.schedule_json THEN 1 ELSE retired END,
      active_from = CASE WHEN NEW.enabled = 1 THEN NEW.updated_at ELSE active_from END
    WHERE task_id = OLD.task_id;
  END`;
});
