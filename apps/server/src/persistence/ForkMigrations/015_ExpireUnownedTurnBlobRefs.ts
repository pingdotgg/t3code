import { OrchestrationV2TurnItemJson } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as TurnBlobStore from "../../orchestration-v2/TurnBlobStore.ts";

const decodeTurnItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const encodeTurnItem = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const decodeRefs = Schema.decodeUnknownOption(Schema.fromJsonString(TurnBlobStore.TurnBlobRefs));
const decodeFields = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

// Earlier builds expired a body by deleting its reference row alone, so the item kept reading the
// file while another item held the same content. Only a maintenance pass expired bodies, and every
// pass leaves the backfill mark, so a database without the mark has nothing to repair.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const marks = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_metadata
    WHERE projection_name = 'turn-blob-backfill-through'
  `;
  if (marks.length === 0) return;
  const rows = yield* sql<{
    readonly turn_item_id: string;
    readonly payload_json: string;
    readonly blob_refs_json: string;
    readonly unowned: string;
  }>`
    SELECT item.turn_item_id, item.payload_json, item.blob_refs_json,
      json_group_array(ref.key) AS unowned
    FROM orchestration_v2_projection_turn_items AS item, json_each(item.blob_refs_json) AS ref
    WHERE item.blob_refs_json IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_turn_item_blobs AS blob
        WHERE blob.turn_item_id = item.turn_item_id AND blob.field_name = ref.key
      )
    GROUP BY item.turn_item_id
  `;
  for (const row of rows) {
    const item = decodeTurnItem(row.payload_json);
    const refs = decodeRefs(row.blob_refs_json);
    const fields = decodeFields(row.unowned);
    // Readers fail on such a row too; it waits for a projection rebuild.
    if (Option.isNone(item) || Option.isNone(refs) || Option.isNone(fields)) continue;
    const expired = TurnBlobStore.expireTurnItem(
      item.value,
      refs.value,
      new Set(fields.value),
      TurnBlobStore.defaultTurnBlobPolicy,
    );
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items
      SET payload_json = ${encodeTurnItem(expired.item)}, blob_refs_json = ${expired.refsJson}
      WHERE turn_item_id = ${row.turn_item_id}
    `;
  }
});
