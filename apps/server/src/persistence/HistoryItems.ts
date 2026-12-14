import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  HistoryBlockError,
  type HistoryBlock,
  type HistoryBlockHandler,
  MAX_HISTORY_BLOCK_BYTES,
  MAX_HISTORY_BLOCK_ROWS,
  type makeHistoryBlockReader,
  readHistoryBlock,
  prepareHistoryBlock,
  publishHistoryBlock,
  restoreHistoryBlock,
} from "./HistoryBlocks.ts";
import { historyRunEligible } from "./HistoryRunEligibility.ts";

// Version 1 follows the original table order, including the exact stored JSON string.
const optionalText = Schema.NullOr(Schema.String);
const ItemRow = Schema.Tuple([
  Schema.String,
  Schema.String,
  Schema.String,
  optionalText,
  optionalText,
  optionalText,
  optionalText,
  Schema.BigInt,
  Schema.String,
  Schema.String,
  Schema.String,
  Schema.String,
  Schema.BigInt,
]);
type ItemRow = typeof ItemRow.Type;
const isItemRow = Schema.is(ItemRow);
const itemColumns =
  "turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output";

export interface ItemPayloadRow {
  readonly turn_item_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly block_id: number | null;
  readonly row_index: number | null;
  readonly payload_json: string;
}

function itemAt(block: HistoryBlock, index: number) {
  const row = block.rows[index];
  return block.family === "items" &&
    isItemRow(row) &&
    row[1] === block.threadId &&
    row[2] === block.runId
    ? row
    : undefined;
}

// The caller holds the snapshot from page selection through lookup. Group by block so
// a long export releases each decoded block as soon as its last requested item is copied.
export const readItemPayloads = Effect.fn("HistoryItems.read")(function* <A extends ItemPayloadRow>(
  sql: SqlClient.SqlClient,
  rows: readonly A[],
  readBlock?: ReturnType<typeof makeHistoryBlockReader>,
) {
  const groups = new Map<number, number[]>();
  for (const [index, row] of rows.entries()) {
    if (row.block_id === null) continue;
    const group = groups.get(row.block_id);
    if (group) group.push(index);
    else groups.set(row.block_id, [index]);
  }
  if (groups.size === 0) return rows;
  const result = rows.slice();
  for (const [id, indexes] of groups) {
    const block = yield* readBlock ? readBlock("items", id) : readHistoryBlock(sql, "items", id);
    for (const index of indexes) {
      const row = rows[index]!;
      const item = row.row_index === null ? undefined : itemAt(block, row.row_index);
      if (
        !item ||
        item[0] !== row.turn_item_id ||
        item[1] !== row.thread_id ||
        item[2] !== row.run_id
      ) {
        return yield* new HistoryBlockError({ reason: "identity" });
      }
      result[index] = { ...row, payload_json: item[11] };
    }
  }
  return result;
});

const lookupColumns =
  "row_index, turn_item_id, thread_id, run_id, node_id, parent_item_id, ordinal, type, status, inline_work_output, payload_bytes, output_bytes, payload_json";

function itemValues(sql: SqlClient.SqlClient, rows: readonly ItemRow[]) {
  return sql.join(
    ", ",
    false,
  )(
    rows.map(
      (row, index) => sql`(${index}, ${sql.join(", ", false)(row.map((cell) => sql`${cell}`))})`,
    ),
  );
}

function itemLookup(sql: SqlClient.SqlClient, rows: readonly ItemRow[]) {
  return sql`
    WITH originals (row_index, ${sql.literal(itemColumns)}) AS (VALUES ${itemValues(sql, rows)})
    SELECT row_index, turn_item_id, thread_id, run_id, node_id, parent_item_id, ordinal, type, status,
      inline_work_output, octet_length(payload_json),
      CASE WHEN type IN ('dynamic_tool', 'command_execution') THEN (
        SELECT COALESCE(SUM(octet_length(value)), 0) FROM json_tree(originals.payload_json, '$.output')
        WHERE type = 'text'
      ) ELSE 0 END,
      CASE
        WHEN type = 'dynamic_tool' THEN json_object('toolName', json_extract(payload_json, '$.toolName'))
        WHEN type = 'command_execution' AND json_extract(payload_json, '$.input') = 'Preparing workspace'
          THEN '{"input":"Preparing workspace"}'
        ELSE '{}'
      END
    FROM originals
  `;
}

const verifiedRows = Effect.fn("HistoryItems.verify")(function* (
  sql: SqlClient.SqlClient,
  block: HistoryBlock,
) {
  const rows: ItemRow[] = [];
  for (let i = 0; i < block.rows.length; i++) {
    const row = itemAt(block, i);
    if (!row) return yield* new HistoryBlockError({ reason: "identity" });
    rows.push(row);
  }
  const [invalid] = yield* sql`
    SELECT 1 WHERE (SELECT COUNT(*) FROM history_items WHERE block_id = ${block.blockId}) <> ${rows.length}
      OR EXISTS (
        ${itemLookup(sql, rows)}
        EXCEPT SELECT ${sql.literal(lookupColumns)} FROM history_items WHERE block_id = ${block.blockId}
      )
      OR EXISTS (
        SELECT 1 FROM history_items packed
        JOIN orchestration_v2_projection_turn_items ordinary USING(turn_item_id)
        WHERE packed.block_id = ${block.blockId}
      )
  `;
  if (invalid) return yield* new HistoryBlockError({ reason: "integrity" });
  return rows;
});

export const verifyHistoryItems: HistoryBlockHandler = (sql, block) =>
  Effect.asVoid(verifiedRows(sql, block));

export const restoreHistoryItems: HistoryBlockHandler = Effect.fn("HistoryItems.restore")(
  function* (sql, block) {
    const rows = yield* verifiedRows(sql, block);
    yield* sql`DELETE FROM history_items WHERE block_id = ${block.blockId}`;
    const restored = yield* sql`
    WITH originals (row_index, ${sql.literal(itemColumns)}) AS (VALUES ${itemValues(sql, rows)})
    INSERT INTO orchestration_v2_projection_turn_items (${sql.literal(itemColumns)})
    SELECT ${sql.literal(itemColumns)} FROM originals RETURNING turn_item_id
  `;
    if (restored.length !== rows.length)
      return yield* new HistoryBlockError({ reason: "integrity" });
  },
);

export const restoreItemForWrite = Effect.fn("HistoryItems.restoreForWrite")(function* (
  sql: SqlClient.SqlClient,
  id: string,
) {
  const [lookup] = yield* sql<{
    block_id: number;
  }>`SELECT block_id FROM history_items WHERE turn_item_id = ${id}`;
  if (lookup) yield* restoreHistoryBlock(sql, "items", lookup.block_id, restoreHistoryItems);
});

const Cursor = Schema.fromJsonString(
  Schema.Struct({
    run: Schema.String,
    after: Schema.NullOr(Schema.Tuple([Schema.Number, Schema.String])),
  }),
);
const decodeCursor = Schema.decodeUnknownEffect(Cursor);
const encodeCursor = Schema.encodeEffect(Cursor);

export const workTypes: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "reasoning",
  "file_change",
  "web_search",
  "file_search",
]);
export const settledStatuses: ReadonlySet<string> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

// Only these settled work types can be folded without their body. Conversation and
// control rows, including attachment owners, keep their normal SQL indexes.
function eligibleWork(sql: SqlClient.SqlClient, cutoff: string) {
  return sql`
    type IN ${sql.in([...workTypes])}
    AND status IN ${sql.in([...settledStatuses])}
    AND inline_work_output = 0
    AND julianday(updated_at) <= julianday(${cutoff})
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
      WHERE turn.provider_turn_id = item.provider_turn_id
        AND turn.status IN ('pending','starting','running','waiting')
    )
    AND CASE WHEN json_valid(payload_json) THEN
      json_extract(payload_json, '$.streaming') IS NOT 1
      AND json_extract(payload_json, '$.type') = type
      AND json_extract(payload_json, '$.id') = turn_item_id
      AND json_extract(payload_json, '$.threadId') = thread_id
      AND json_extract(payload_json, '$.runId') = run_id
      AND json_extract(payload_json, '$.status') = status
      AND json_extract(payload_json, '$.providerThreadId') IS provider_thread_id
      AND json_extract(payload_json, '$.providerTurnId') IS provider_turn_id
      AND (type <> 'dynamic_tool' OR (
        payload_json NOT LIKE '%htmlRender%' AND payload_json NOT LIKE '%t3McpApp%'
        AND payload_json NOT LIKE '%preview_recording_stop%' AND payload_json NOT LIKE '%viewedImagePath%'
      ))
    END
  `;
}

function eligibleRun(sql: SqlClient.SqlClient, cutoff: string, runId: string) {
  return sql`SELECT run.thread_id FROM orchestration_v2_projection_runs run
    WHERE run.run_id = ${runId} AND ${historyRunEligible(sql, cutoff)}`;
}

export const packItemsStep = Effect.fn("HistoryItems.pack")(function* (
  sql: SqlClient.SqlClient,
  cutoff: string,
  cursor: string | null,
  saveProgress: (next: string | null) => Effect.Effect<void, SqlError.SqlError>,
  mode: "offline" | "background" = "offline",
) {
  const previous = cursor === null ? null : yield* decodeCursor(cursor);
  const after = previous?.after;
  const runId = after
    ? previous!.run
    : (yield* sql<{ run_id: string }>`
    SELECT run_id FROM orchestration_v2_projection_runs
    WHERE run_id > ${previous?.run ?? ""} AND octet_length(run_id) <= 4096
      AND instr(run_id, char(0)) = 0
    ORDER BY run_id LIMIT 1
  `.pipe(NodeSqliteClient.readOnly))[0]?.run_id;
  const skip = (next: string | null) =>
    sql
      .withTransaction(saveProgress(next))
      .pipe(Effect.as({ done: next === null, packedRows: 0, inputBytes: 0 }));
  if (runId === undefined) return yield* skip(null);

  // Charge all text bytes plus the maximum framing before fetching a payload.
  // A page of ineligible or oversized rows must still advance the cursor.
  // Each retirement updates the ordinary indexes and both count triggers under the writer lock.
  const pageSize = Math.min(mode === "background" ? 16 : 128, MAX_HISTORY_BLOCK_ROWS);
  const size = sql`74 + octet_length(turn_item_id) + octet_length(thread_id) + octet_length(run_id)
        + coalesce(octet_length(node_id),0) + coalesce(octet_length(provider_thread_id),0)
        + coalesce(octet_length(provider_turn_id),0) + coalesce(octet_length(parent_item_id),0)
        + octet_length(type) + octet_length(status) + octet_length(updated_at) + octet_length(payload_json)`;
  const page = yield* sql<{ turn_item_id: string; ordinal: number; bytes: number }>`
    SELECT turn_item_id, ordinal, CASE WHEN
      type IN ${sql.in([...workTypes])}
      AND status IN ${sql.in([...settledStatuses])} AND inline_work_output = 0
      AND julianday(updated_at) <= julianday(${cutoff})
      THEN ${size}
      ELSE 0 END AS bytes
    FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
    WHERE run_id = ${runId} AND thread_id = (${eligibleRun(sql, cutoff, runId)})
      AND ordinal BETWEEN 0 AND 9007199254740991 AND typeof(ordinal) = 'integer'
      AND octet_length(thread_id) <= 4096 AND octet_length(turn_item_id) <= 4096
      AND instr(turn_item_id, char(0)) = 0
      ${after ? sql`AND (ordinal, turn_item_id) > (${after[0]}, ${after[1]})` : sql``}
    ORDER BY ordinal, turn_item_id LIMIT ${pageSize}
  `.pipe(NodeSqliteClient.readOnly);
  let bytes = 0;
  const keys = [];
  let last;
  for (const row of page) {
    if (row.bytes > 0 && row.bytes <= MAX_HISTORY_BLOCK_BYTES) {
      if (bytes + row.bytes > MAX_HISTORY_BLOCK_BYTES) break;
      bytes += row.bytes;
      keys.push(sql`(${row.turn_item_id}, ${row.bytes})`);
    }
    last = row;
  }
  const next = yield* encodeCursor({
    run: runId,
    after:
      last && (last !== page.at(-1) || page.length === pageSize)
        ? [last.ordinal, last.turn_item_id]
        : null,
  });
  if (keys.length === 0) return yield* skip(next);

  const selected = sql`
    WITH wanted(id, bytes) AS (VALUES ${sql.join(", ", false)(keys)})
    SELECT ${sql.literal(itemColumns)} FROM wanted
    CROSS JOIN orchestration_v2_projection_turn_items AS item ON item.turn_item_id = wanted.id
    WHERE run_id = ${runId} AND ${size} = wanted.bytes
      AND thread_id = (${eligibleRun(sql, cutoff, runId)})
      AND ${eligibleWork(sql, cutoff)}
    ORDER BY ordinal, turn_item_id
  `;
  const values = yield* sql`${selected}`.values.pipe(
    Effect.provideService(SqlClient.SafeIntegers, true),
    NodeSqliteClient.readOnly,
  );
  const rows = values.filter(isItemRow);
  if (rows.length === 0 || rows.length !== values.length) return yield* skip(next);
  const prepared = yield* prepareHistoryBlock(
    { family: "items", threadId: rows[0]![1], runId },
    rows,
  );

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // Compare in SQLite. JS text decoding can truncate NULs or replace invalid UTF-8.
      const [changed] = yield* sql`
      WITH originals (row_index, ${sql.literal(itemColumns)}) AS (VALUES ${itemValues(sql, rows)}),
        current AS MATERIALIZED (${selected})
      SELECT 1 WHERE (SELECT COUNT(*) FROM current) <> ${rows.length} OR EXISTS (
        SELECT ${sql.literal(itemColumns)} FROM originals EXCEPT SELECT * FROM current
      )
    `;
      if (changed) {
        yield* saveProgress(next);
        return { done: false, packedRows: 0, inputBytes: prepared.rawBytes };
      }
      const blockId = yield* publishHistoryBlock(sql, prepared);
      const retired = yield* sql`
      DELETE FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id IN ${sql.in(rows.map((row) => row[0]))} RETURNING turn_item_id
    `;
      if (retired.length !== rows.length)
        return yield* new HistoryBlockError({ reason: "integrity" });
      yield* sql`
      INSERT INTO history_items (block_id, ${sql.literal(lookupColumns)})
      SELECT ${blockId}, * FROM (${itemLookup(sql, rows)})
    `;
      yield* verifyHistoryItems(sql, { ...prepared, blockId });
      yield* saveProgress(next);
      return { done: false, packedRows: rows.length, inputBytes: prepared.rawBytes };
    }),
  );
});

// Used inside both the snapshot reader and the writer's compare-and-swap transaction.
export const readItemById = Effect.fn("HistoryItems.byId")(function* (
  sql: SqlClient.SqlClient,
  itemId: string,
  threadId?: string,
) {
  const rows = yield* sql<ItemPayloadRow>`
    SELECT turn_item_id, thread_id, run_id, block_id, row_index, payload_json
    FROM timeline_items WHERE turn_item_id = ${itemId}
    ${threadId === undefined ? sql`` : sql`AND thread_id = ${threadId}`}
  `;
  if (rows.length > 1) return yield* new HistoryBlockError({ reason: "identity" });
  return yield* readItemPayloads(sql, rows);
});

export const readItemSources = Effect.fn("HistoryItems.sources")(function* (
  sql: SqlClient.SqlClient,
  sources: string,
  readBlock?: ReturnType<typeof makeHistoryBlockReader>,
) {
  const rows = yield* sql<ItemPayloadRow>`
    SELECT item.thread_id, item.turn_item_id, item.payload_json, item.run_id, item.block_id, item.row_index
    FROM json_each(${sources}) wanted CROSS JOIN timeline_items item
      ON item.turn_item_id = json_extract(wanted.value, '$.id')
      AND +item.thread_id = json_extract(wanted.value, '$.threadId')
  `;
  return yield* readItemPayloads(sql, rows, readBlock);
});
