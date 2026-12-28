import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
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
// Pages hold keys only: old payloads can carry many MB of image data each, so they load one at a time.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Page by rowid: walking the TEXT primary key's index costs a random table read per row.
  let afterRowid = 0;
  while (true) {
    const rows = yield* sql<{ readonly rowid: number }>`
      SELECT rowid
      FROM orchestration_v2_projection_turn_items
      WHERE rowid > ${afterRowid}
        AND type = 'dynamic_tool'
        AND instr(payload_json, 'image') > 0
        AND json_valid(payload_json)
      ORDER BY rowid
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const [item] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE rowid = ${row.rowid}
      `;
      const payloadJson = strippedPayloadJson(item!.payload_json);
      if (payloadJson === undefined) continue;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${payloadJson}
        WHERE rowid = ${row.rowid}
      `;
    }
    if (rows.length < pageSize) break;
    afterRowid = rows.at(-1)!.rowid;
  }

  let afterSequence = 0;
  while (true) {
    const rows = yield* sql<{ readonly sequence: number }>`
      SELECT sequence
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
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE sequence = ${row.sequence}
      `;
      const payloadJson = strippedPayloadJson(event!.payload_json);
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
