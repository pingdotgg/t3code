import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Serves multi-repository worktree lookups without scanning every thread and workspace revision.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_workspace_checkout_roots (
      checkout_root_key TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      PRIMARY KEY (checkout_root_key, revision_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    INSERT OR IGNORE INTO orchestration_v2_workspace_checkout_roots (
      checkout_root_key,
      revision_id
    )
    SELECT
      lower(rtrim(replace(trim(json_extract(r.value, '$.checkoutRoot')), char(92), '/'), '/')),
      wr.revision_id
    FROM orchestration_v2_projection_workspace_revisions AS wr,
      json_each(wr.payload_json, '$.resources') AS r
    WHERE json_valid(wr.payload_json)
      AND json_type(r.value, '$.checkoutRoot') = 'text'
      AND trim(json_extract(r.value, '$.checkoutRoot')) <> ''
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_workspace_checkout_roots_ai
    AFTER INSERT ON orchestration_v2_projection_workspace_revisions
    WHEN json_valid(NEW.payload_json)
    BEGIN
      INSERT OR IGNORE INTO orchestration_v2_workspace_checkout_roots (
        checkout_root_key,
        revision_id
      )
      SELECT
        lower(rtrim(replace(trim(json_extract(r.value, '$.checkoutRoot')), char(92), '/'), '/')),
        NEW.revision_id
      FROM json_each(NEW.payload_json, '$.resources') AS r
      WHERE json_type(r.value, '$.checkoutRoot') = 'text'
        AND trim(json_extract(r.value, '$.checkoutRoot')) <> '';
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_workspace_checkout_roots_ad
    AFTER DELETE ON orchestration_v2_projection_workspace_revisions
    BEGIN
      DELETE FROM orchestration_v2_workspace_checkout_roots
      WHERE revision_id = OLD.revision_id;
    END
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_workspace_id_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workspace.id') END,
      thread_id
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workspace.id') END IS NOT NULL
  `;

  // Serves DeliverySyncReactor.drain without scanning non-delivery or archived work items.
  yield* sql`
    CREATE INDEX IF NOT EXISTS work_items_active_delivery_idx
    ON work_items(id)
    WHERE json_extract(item_json, '$.delivery') IS NOT NULL
      AND json_extract(item_json, '$.archived') = 0
  `;
});
