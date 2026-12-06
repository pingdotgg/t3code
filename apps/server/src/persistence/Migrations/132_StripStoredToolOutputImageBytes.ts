import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { stripUnservedToolOutputImageBytes } from "../../orchestration-v2/toolOutputImageBytes.ts";

const pageSize = 200;

function strippedPayloadJson(payloadJson: string): string | undefined {
  const item = JSON.parse(payloadJson) as OrchestrationV2TurnItem;
  const stripped = stripUnservedToolOutputImageBytes(item);
  return stripped === item ? undefined : JSON.stringify(stripped);
}

// Ingest strips these bytes now; slim rows stored earlier, events too so a projection rebuild cannot restore them.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  let afterItemId = "";
  while (true) {
    const rows = yield* sql<{ readonly turn_item_id: string; readonly payload_json: string }>`
      SELECT turn_item_id, payload_json
      FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id > ${afterItemId}
        AND type = 'dynamic_tool'
        AND instr(payload_json, 'image') > 0
        AND json_valid(payload_json)
      ORDER BY turn_item_id
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const payloadJson = strippedPayloadJson(row.payload_json);
      if (payloadJson === undefined) continue;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${payloadJson}
        WHERE turn_item_id = ${row.turn_item_id}
      `;
    }
    if (rows.length < pageSize) break;
    afterItemId = rows.at(-1)!.turn_item_id;
  }

  let afterSequence = 0;
  while (true) {
    const rows = yield* sql<{ readonly sequence: number; readonly payload_json: string }>`
      SELECT sequence, payload_json
      FROM orchestration_events
      WHERE sequence > ${afterSequence}
        AND application_event_version = 2 AND aggregate_kind = 'thread'
        AND event_type = 'turn-item.updated'
        AND instr(payload_json, 'image') > 0
        AND json_valid(payload_json)
        AND json_extract(payload_json, '$.type') = 'dynamic_tool'
      ORDER BY sequence
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const payloadJson = strippedPayloadJson(row.payload_json);
      if (payloadJson === undefined) continue;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = ${payloadJson}
        WHERE sequence = ${row.sequence}
      `;
    }
    if (rows.length < pageSize) break;
    afterSequence = rows.at(-1)!.sequence;
  }
});
