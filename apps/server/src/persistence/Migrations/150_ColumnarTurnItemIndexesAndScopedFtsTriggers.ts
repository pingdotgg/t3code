import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { recreateMessageSearchTriggers } from "../../orchestration-v2/messageSearchIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Scope thread FTS triggers to exclusion columns so column-only updated_at touches skip them.
  yield* recreateMessageSearchTriggers(sql);

  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN tool_name TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN is_workspace_prep INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN message_id TEXT`;

  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET
      tool_name = CASE
        WHEN type = 'dynamic_tool' AND json_valid(payload_json)
        THEN json_extract(payload_json, '$.toolName')
      END,
      is_workspace_prep = CASE
        WHEN type = 'command_execution' AND json_valid(payload_json)
          AND json_extract(payload_json, '$.input') = 'Preparing workspace'
        THEN 1 ELSE 0
      END,
      message_id = CASE
        WHEN type IN ('user_message', 'assistant_message') AND json_valid(payload_json)
        THEN json_extract(payload_json, '$.messageId')
      END
    WHERE type IN ('dynamic_tool', 'command_execution', 'user_message', 'assistant_message')
  `;

  // Replace JSON expression indexes with plain column indexes so streaming payload updates parse no JSON.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_fold_run_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_fold_run_idx
    ON orchestration_v2_projection_turn_items(
      run_id, ordinal, turn_item_id, thread_id, type, status, node_id, parent_item_id,
      inline_work_output, tool_name, is_workspace_prep
    )
    WHERE inline_work_output >= 0
  `;

  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_message_ordinal_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_message_ordinal_idx
    ON orchestration_v2_projection_turn_items(thread_id, message_id, ordinal, type)
    WHERE type IN ('user_message', 'assistant_message')
  `;
});
