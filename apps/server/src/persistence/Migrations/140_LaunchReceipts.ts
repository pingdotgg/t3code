import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Old rows and old INSERTs get ''. New writers bind a result or NULL explicitly.
  yield* sql`ALTER TABLE orchestration_command_receipts ADD COLUMN launch_result TEXT DEFAULT ''`;

  // The same run can be prepared by its launch or by a separate retry command.
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN workspace_setup TEXT`;

  // Older servers use the same keys for a fresh draft and a launch whose run event
  // was pruned. They can also start setup before SQLite has any record of it.
  // A command id may contain NUL. SQLite GLOB stops there, so compare the caller's suffix as bytes.
  yield* sql`
    CREATE TRIGGER reject_legacy_launch_retry
    AFTER INSERT ON orchestration_command_receipts
    WHEN NEW.command_type = 'message.dispatch' AND NEW.launch_result = ''
      AND (substr(CAST(NEW.command_id AS BLOB), -length(':initial-message')) = CAST(':initial-message' AS BLOB)
        OR NEW.command_id GLOB 'command:mcp:*:dispatch-thread:*')
    BEGIN
      SELECT RAISE(ABORT, 'Launch retry requires a server that supports launch receipts');
    END
  `;
});
