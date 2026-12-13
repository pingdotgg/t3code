import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A cached child can still contain the old ID of a row moved to another thread.
  // Resume those clients from a snapshot without changing the event pruning boundary.
  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
    SELECT 'claude-transcript-ownership', 1, sequence, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM orchestration_events ORDER BY sequence DESC LIMIT 1
  `;

  // Published servers can ignore the migration ledger. Abort the whole write so its event
  // and position roll back too. An upsert fires just one of these two triggers.
  for (const [table, key, kind] of [
    ["turn_items", "turn_item_id", "turn-item"],
    ["messages", "message_id", "message"],
    ["nodes", "node_id", "node"],
  ]) {
    yield* sql.unsafe(`
      CREATE TRIGGER orchestration_v2_claude_workflow_${table}_owner
      BEFORE UPDATE OF thread_id ON orchestration_v2_projection_${table}
      WHEN OLD.thread_id <> NEW.thread_id AND (OLD.run_id IS NULL OR NEW.run_id IS NULL)
        AND OLD.${key} GLOB '${kind}:provider:claudeAgent:native-item:*'
      BEGIN
        SELECT RAISE(ABORT, 'Claude workflow transcript ID conflict. Update T3 Code.');
      END
    `);
    yield* sql.unsafe(`
      CREATE TRIGGER orchestration_v2_claude_workflow_${table}_duplicate
      AFTER INSERT ON orchestration_v2_projection_${table}
      WHEN NEW.${key} GLOB '${kind}:provider:claudeAgent:native-item:*'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_${table}
          WHERE ${key} = 'workflow:' || NEW.thread_id || ':' || NEW.${key}
        )
      BEGIN
        SELECT RAISE(ABORT, 'Claude workflow transcript ID conflict. Update T3 Code.');
      END
    `);
  }
});
