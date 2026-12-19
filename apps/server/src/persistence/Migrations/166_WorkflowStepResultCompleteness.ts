import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

// Older builds cut serialized step results past 8,000 UTF-16 code units on grapheme boundaries and
// stored the clipped text with a trailing ellipsis as a JSON string. Stored JSON > 8,000 units is
// guaranteed clipped; <= 8,000 units matching an incomplete JSON prefix + ellipsis is ambiguous
// because a multi-code-unit grapheme cluster at 8,000 can shorten the preview below 8,000 units.
const LEGACY_STEP_RESULT_KEPT = 8_000;
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));
const decodeJsonValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

const legacyStepResultCompleteness = (resultJson: string): "complete" | "truncated" | "unknown" => {
  const decoded = decodeJsonString(resultJson);
  if (Option.isNone(decoded) || !decoded.value.endsWith("…")) return "complete";
  const prefix = decoded.value.slice(0, -1);
  const first = prefix[0];
  if (first !== "{" && first !== "[" && first !== '"') return "complete";
  if (Option.isSome(decodeJsonValue(prefix))) return "complete";
  return resultJson.length > LEGACY_STEP_RESULT_KEPT ? "truncated" : "unknown";
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE workflow_steps ADD COLUMN result_completeness TEXT NOT NULL DEFAULT 'complete'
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
    const completeness = legacyStepResultCompleteness(row.result_json);
    if (completeness === "complete") continue;
    yield* sql`
      UPDATE workflow_steps SET result_completeness = ${completeness}
      WHERE run_id = ${row.run_id} AND name = ${row.name}
    `;
  }
});
