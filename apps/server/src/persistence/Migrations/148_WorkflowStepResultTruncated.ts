import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

// Older builds cut serialized step results past 8,000 UTF-16 code units and stored the clipped
// text with a trailing ellipsis as a JSON string, so only truncated rows can exceed 8,000 units.
const LEGACY_STEP_RESULT_KEPT = 8_000;
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE workflow_steps ADD COLUMN result_truncated INTEGER NOT NULL DEFAULT 0
  `;
  const candidates = yield* sql<{
    readonly run_id: string;
    readonly name: string;
    readonly result_json: string;
  }>`
    SELECT run_id, name, result_json FROM workflow_steps
    WHERE result_json IS NOT NULL
      AND substr(result_json, 1, 1) = '"'
      AND substr(result_json, -2) = '…"'
  `;
  for (const row of candidates) {
    if (row.result_json.length <= LEGACY_STEP_RESULT_KEPT) continue;
    const decoded = decodeJsonString(row.result_json);
    if (Option.isNone(decoded) || !decoded.value.endsWith("…")) continue;
    yield* sql`
      UPDATE workflow_steps SET result_truncated = 1
      WHERE run_id = ${row.run_id} AND name = ${row.name}
    `;
  }
});
