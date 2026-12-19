import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Removing a timer must not remove evidence of a dispatch that is still running.
  yield* sql`CREATE TABLE trogon_task_attempts (
    task_id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    schedule_id TEXT NOT NULL,
    sequence TEXT NOT NULL,
    slot TEXT NOT NULL,
    superseded INTEGER NOT NULL DEFAULT 0
  ) STRICT`;
  if (
    (yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_tasks'`).length
  ) {
    yield* sql`INSERT INTO trogon_task_attempts
      SELECT t.task_id, t.last_run_at, s.schedule_id, s.running_sequence, s.running_at,
        s.retired OR NOT t.enabled OR s.running_at < COALESCE(s.active_from, '')
      FROM scheduled_tasks t JOIN trogon_task_schedules s USING (task_id, created_at)
      WHERE t.last_run_status = 'running' AND t.last_run_at IS NOT NULL
        AND s.running_sequence IS NOT NULL AND s.running_at IS NOT NULL`;
    yield* sql`CREATE TRIGGER trogon_attempt_edited AFTER UPDATE OF schedule_json, enabled ON scheduled_tasks
      WHEN OLD.schedule_json <> NEW.schedule_json OR OLD.enabled <> NEW.enabled BEGIN
        UPDATE trogon_task_attempts SET superseded = 1 WHERE task_id = OLD.task_id;
      END`;
    // Release the attempt even when an unaccepted slot is left for redelivery.
    yield* sql`CREATE TRIGGER trogon_attempt_finished AFTER UPDATE OF last_run_status ON scheduled_tasks
      WHEN OLD.last_run_status = 'running' AND NEW.last_run_status <> 'running' BEGIN
        DELETE FROM trogon_task_attempts WHERE task_id = OLD.task_id;
      END`;
    yield* sql`CREATE TRIGGER trogon_attempt_deleted AFTER DELETE ON scheduled_tasks BEGIN
      DELETE FROM trogon_task_attempts WHERE task_id = OLD.task_id;
    END`;
  }
  yield* sql`ALTER TABLE trogon_task_schedules DROP COLUMN running_sequence`;
  yield* sql`ALTER TABLE trogon_task_schedules DROP COLUMN running_at`;
});
