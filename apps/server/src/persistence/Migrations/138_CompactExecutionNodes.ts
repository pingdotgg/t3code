import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Both progress deduplication paths compare the encoded JSON byte for byte. Keep the
  // field order of OrchestrationV2ExecutionNodeJson and leave old rows intact until maintenance.
  yield* sql`ALTER TABLE orchestration_v2_projection_nodes ADD COLUMN compact INTEGER`;
  yield* sql`
    ALTER TABLE orchestration_v2_projection_nodes ADD COLUMN node_prefix TEXT AS (
      rtrim(json_object(
        'id', node_id, 'threadId', thread_id, 'runId', run_id, 'parentNodeId', parent_node_id,
        'rootNodeId', root_node_id, 'kind', kind, 'status', status
      ), '}') || ','
    ) VIRTUAL
  `;
  yield* sql`
    ALTER TABLE orchestration_v2_projection_nodes ADD COLUMN node_suffix TEXT AS (
      ',"startedAt":' || json_quote(started_at) || ',"completedAt":' || json_quote(completed_at) || '}'
    ) VIRTUAL
  `;
  yield* sql`
    ALTER TABLE orchestration_v2_projection_nodes ADD COLUMN node_json TEXT AS (
      CASE WHEN compact THEN node_prefix || substr(payload_json, 2, length(payload_json) - 2) || node_suffix
        ELSE payload_json END
    ) VIRTUAL
  `;

  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
    SELECT 'compact-nodes-through', 1, COALESCE(MAX(rowid), 0), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM orchestration_v2_projection_nodes
  `;
});
